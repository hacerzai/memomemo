import { COMMANDS, encodeCommand, parseResponse, validateCompartment } from "./dispenser-protocol.js";
import { store } from "./storage.js";
import { escapeHtml, formatDate, uid } from "./utils.js";
import { toast } from "./notifications.js";
import { t } from "./i18n.js";

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

class DispenserService extends EventTarget {
  constructor() {
    super();
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.connected = false;
    this.busy = false;
    this.demoMode = store.data.dispenser.demoMode;
    this.readLoopActive = false;
    this.pending = [];
    this.deviceLabel = "";
    this.currentDispense = null;
    this.retryUsed = false;
  }

  get serialSupported() {
    return "serial" in navigator;
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail: { ...detail, connected: this.connected, busy: this.busy, demoMode: this.demoMode } }));
    this.dispatchEvent(new CustomEvent("state", { detail: this.state() }));
  }

  state() {
    return {
      supported: this.serialSupported,
      connected: this.connected,
      busy: this.busy,
      demoMode: this.demoMode,
      deviceLabel: this.deviceLabel,
      currentDispense: this.currentDispense
    };
  }

  log(direction, message, level = "info") {
    const entry = { id: uid("log"), timestamp: new Date().toISOString(), direction, message, level };
    store.update((data) => {
      data.dispenser.activity.push(entry);
      data.dispenser.activity = data.dispenser.activity.slice(-200);
    });
    this.emit("log", entry);
  }

  setDemoMode(enabled) {
    if (this.busy) throw new Error("Wait for the current device action to finish.");
    this.demoMode = Boolean(enabled);
    store.update((data) => { data.dispenser.demoMode = this.demoMode; });
    this.emit("mode");
  }

  async connect() {
    if (!this.serialSupported) throw new Error("Web Serial is unavailable. Use Chrome or Edge on desktop, or enable Demo mode.");
    if (this.connected) return this.state();
    try {
      this.port = await navigator.serial.requestPort();
      await this.port.open({ baudRate: 115200 });
      const info = this.port.getInfo?.() ?? {};
      this.deviceLabel = info.usbVendorId
        ? `USB ${info.usbVendorId.toString(16).padStart(4, "0")}:${(info.usbProductId ?? 0).toString(16).padStart(4, "0")}`
        : "Authorized serial device";
      this.writer = this.port.writable.getWriter();
      this.connected = true;
      this.readLoop();
      navigator.serial.addEventListener("disconnect", this.onDisconnect);
      this.log("system", `Connected to ${this.deviceLabel}`);
      const ready = this.waitFor(["READY", "BUSY", "ERROR"], 4000);
      await this.send(COMMANDS.ping());
      const response = await ready;
      if (response.type === "BUSY") throw new Error("The device is busy. Press STOP only if it is safe, then reconnect.");
      return this.state();
    } catch (error) {
      if (error.name === "NotFoundError") throw new Error("Connection was cancelled. No device was changed.");
      await this.disconnect({ quiet: true });
      throw error;
    }
  }

  onDisconnect = (event) => {
    if (event.target === this.port || event.port === this.port) {
      this.connected = false;
      this.busy = false;
      this.log("system", "Device disconnected unexpectedly.", "error");
      this.rejectPending(new Error("The pill dispenser disconnected."));
      this.emit("disconnect");
    }
  };

  async disconnect({ quiet = false } = {}) {
    this.readLoopActive = false;
    try { await this.reader?.cancel(); } catch { /* no active reader */ }
    try { this.reader?.releaseLock(); } catch { /* already released */ }
    try { this.writer?.releaseLock(); } catch { /* already released */ }
    try { await this.port?.close(); } catch { /* already closed */ }
    this.reader = null;
    this.writer = null;
    this.port = null;
    this.connected = false;
    this.busy = false;
    navigator.serial?.removeEventListener?.("disconnect", this.onDisconnect);
    this.rejectPending(new Error("The pill dispenser disconnected."));
    if (!quiet) this.log("system", "Device disconnected.");
    this.emit("disconnect");
  }

  async readLoop() {
    if (!this.port?.readable || this.readLoopActive) return;
    this.readLoopActive = true;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      this.reader = this.port.readable.getReader();
      while (this.readLoopActive && this.connected) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) this.handleLine(line);
      }
    } catch (error) {
      if (this.connected) {
        this.log("device", error.message, "error");
        this.rejectPending(error);
      }
    } finally {
      try { this.reader?.releaseLock(); } catch { /* already released */ }
      this.reader = null;
      this.readLoopActive = false;
    }
  }

  handleLine(line) {
    const response = parseResponse(line);
    if (!response) return;
    this.log("device", response.raw, response.type === "ERROR" ? "error" : "info");
    if (response.type === "BUSY") this.busy = true;
    if (["READY", "DISPENSED", "ERROR"].includes(response.type)) this.busy = false;
    if (response.type === "ERROR") {
      this.rejectPending(new Error(response.error));
      this.emit("response", response);
      return;
    }
    if (response.type === "BUSY" && this.pending.length) {
      this.rejectPending(new Error("The device reported BUSY."));
      this.emit("response", response);
      return;
    }
    const pendingIndex = this.pending.findIndex((item) => item.types.includes(response.type));
    if (pendingIndex >= 0) {
      const [pending] = this.pending.splice(pendingIndex, 1);
      clearTimeout(pending.timer);
      pending.resolve(response);
    }
    this.emit("response", response);
  }

  rejectPending(error) {
    this.pending.splice(0).forEach((pending) => {
      clearTimeout(pending.timer);
      pending.reject(error);
    });
  }

  waitFor(types, timeout = 8000) {
    const expected = Array.isArray(types) ? types : [types];
    return new Promise((resolve, reject) => {
      const pending = {
        types: expected,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pending = this.pending.filter((item) => item !== pending);
          reject(new Error(`Device timeout while waiting for ${expected.join(" or ")}.`));
        }, timeout)
      };
      this.pending.push(pending);
    });
  }

  async send(command) {
    if (this.demoMode) {
      this.log("web", `${command} (demo)`);
      return;
    }
    if (!this.connected || !this.writer) throw new Error("Connect the pill dispenser first.");
    const encoded = encodeCommand(command);
    this.log("web", command);
    await this.writer.write(new TextEncoder().encode(encoded));
  }

  async sendAndWait(command, types, timeout) {
    if (this.demoMode) {
      await this.demoCommand(command);
      return { type: Array.isArray(types) ? types[0] : types, raw: "DEMO" };
    }
    const response = this.waitFor(types, timeout);
    await this.send(command);
    return response;
  }

  async demoCommand(command) {
    await wait(250);
    const [name, value] = command.split(":");
    if (name === "DISPENSE") {
      for (const response of [`ROTATING:${value}`, `ALIGNED:${value}`, "FLAP_OPEN", "FLAP_CLOSED", `DISPENSED:${value}`, "READY"]) {
        await wait(response.startsWith("ROTATING") ? store.data.dispenser.rotationDelay : response === "FLAP_OPEN" ? store.data.dispenser.flapDuration : 350);
        this.handleLine(response);
      }
    } else if (name === "ROTATE") {
      this.handleLine(`ROTATING:${value}`);
      await wait(store.data.dispenser.rotationDelay);
      this.handleLine(`ALIGNED:${value}`);
      this.handleLine("READY");
    } else if (name === "OPEN_FLAP") {
      this.handleLine("FLAP_OPEN");
    } else if (name === "CLOSE_FLAP") {
      this.handleLine("FLAP_CLOSED");
      this.handleLine("READY");
    } else if (name === "STOP") {
      this.handleLine("ERROR:STOPPED");
      this.handleLine("READY");
    } else {
      this.handleLine("READY");
    }
  }

  async dispense(medication) {
    if (this.busy) throw new Error("The dispenser is already busy.");
    const compartment = validateCompartment(medication.compartment);
    this.busy = true;
    this.retryUsed = false;
    this.currentDispense = { medicationId: medication.id, compartment, startedAt: new Date().toISOString() };
    this.emit("dispense-start", this.currentDispense);
    try {
      if (this.demoMode) {
        await this.send(COMMANDS.dispense(compartment));
        await this.demoCommand(COMMANDS.dispense(compartment));
      } else {
        const aligned = this.waitFor(["ALIGNED", "ERROR"], 10000);
        const flapOpen = this.waitFor(["FLAP_OPEN", "ERROR"], 14000);
        const flapClosed = this.waitFor(["FLAP_CLOSED", "ERROR"], 18000);
        const dispensed = this.waitFor(["DISPENSED", "ERROR"], 22000);
        await this.send(COMMANDS.dispense(compartment));
        const alignedResponse = await aligned;
        if (alignedResponse.compartment !== compartment) throw new Error("The tray reported the wrong compartment.");
        await flapOpen;
        await flapClosed;
        const dispensedResponse = await dispensed;
        if (dispensedResponse.compartment !== compartment) throw new Error("The device reported the wrong dispensed compartment.");
      }
      const event = {
        id: uid("dispense"),
        medicationId: medication.id,
        medicationName: medication.name,
        dosage: medication.dosage,
        compartment,
        timestamp: new Date().toISOString(),
        demo: this.demoMode,
        result: "device-complete",
        pillConfirmed: false
      };
      store.update((data) => { data.dispenser.lastSuccessfulDispense = event; });
      this.emit("dispense-complete", event);
      return event;
    } catch (error) {
      const failure = {
        id: uid("failure"),
        medicationId: medication.id,
        medicationName: medication.name,
        compartment,
        timestamp: new Date().toISOString(),
        error: error.message
      };
      store.update((data) => { data.dispenser.failures.push(failure); });
      this.log("system", `Dispense failed: ${error.message}`, "error");
      this.emit("dispense-error", failure);
      throw error;
    } finally {
      this.busy = false;
      this.currentDispense = null;
      this.emit("dispense-end");
    }
  }

  async emergencyStop() {
    try { await this.send(COMMANDS.stop()); } finally {
      this.busy = false;
      this.currentDispense = null;
      this.rejectPending(new Error("Emergency stop was pressed."));
      this.log("system", "Emergency stop requested.", "error");
      this.emit("stop");
    }
  }
}

export const dispenser = new DispenserService();

function logMarkup() {
  const entries = store.data.dispenser.activity.slice(-50);
  return entries.length
    ? entries.map((item) => `[${new Date(item.timestamp).toLocaleTimeString()}] ${item.direction.toUpperCase()}  ${item.message}`).join("\n")
    : "No device activity yet.";
}

export function dispenserPage() {
  const state = dispenser.state();
  const due = store.data.medications.filter((item) => item.active && item.compartment);
  const last = store.data.dispenser.lastSuccessfulDispense;
  return `
    <section class="page-section">
      <div class="page-intro">
        <div><p class="eyebrow">Two-servo prototype</p><h2>${t("dispenser.title")}</h2><p>Explicit confirmation is required before every scheduled dispense.</p></div>
        <div class="page-actions">
          <button class="button button-primary" type="button" data-dispenser-action="connect" ${state.connected || state.demoMode ? "disabled" : ""}>${t("dispenser.connect")}</button>
          <button class="button button-danger" type="button" data-dispenser-action="stop">${t("dispenser.stop")}</button>
        </div>
      </div>
      <div class="banner banner-danger"><strong>Prototype safety notice</strong><br>This prototype assists with scheduled dispensing but must not be relied upon as the sole medication-safety system. It does not verify which pill is loaded or whether the correct pill fell.</div>
      <div class="dashboard-grid">
        <article class="card span-5">
          <div class="card-header"><div><h3>Device connection</h3><p class="card-subtitle">${escapeHtml(state.deviceLabel || (state.demoMode ? "Simulated device" : "No serial device selected"))}</p></div><span class="status-pill ${state.connected || state.demoMode ? "status-safe" : "status-warning"}">${state.demoMode ? "Demo" : state.connected ? "Connected" : "Disconnected"}</span></div>
          <div class="dispenser-status">
            <div class="device-orb ${state.connected || state.demoMode ? "connected" : ""} ${state.busy ? "busy" : ""}" aria-hidden="true"></div>
            <div><strong>${state.busy ? t("dispenser.busy") : t("dispenser.ready")}</strong><p>${state.demoMode ? "No physical pills will move." : state.connected ? "Serial connection is active." : "Use a supported desktop browser to connect."}</p></div>
          </div>
          <label class="setting-row">
            <span><strong>${t("dispenser.demo")}</strong><small>Safely simulate all responses.</small></span>
            <input type="checkbox" role="switch" data-dispenser-setting="demoMode" ${state.demoMode ? "checked" : ""} ${state.busy ? "disabled" : ""}>
          </label>
          ${state.connected ? '<button class="button button-secondary button-block" type="button" data-dispenser-action="disconnect">Disconnect</button>' : ""}
        </article>
        <article class="card span-7">
          <div class="card-header"><div><h3>Scheduled dispense</h3><p class="card-subtitle">Select only a medication that is due.</p></div></div>
          ${due.length ? `<div class="data-list">${due.map((medication) => `
            <div class="data-row">
              <div class="data-row-main"><h3>${escapeHtml(medication.name)}</h3><p>${escapeHtml(medication.dosage)} · ${escapeHtml(medication.time)} · compartment ${medication.compartment}</p></div>
              <button class="button button-primary" type="button" data-dispenser-action="dispense" data-medication-id="${medication.id}" ${state.busy ? "disabled" : ""}>Review and dispense</button>
            </div>`).join("")}</div>` : '<div class="empty-state"><p>Assign a medication to compartment 1–4 before dispensing.</p></div>'}
        </article>
        <article class="card span-6 advanced-only">
          <div class="card-header"><div><h3>${t("dispenser.manual")}</h3><p class="card-subtitle">Use only while watching the machine.</p></div></div>
          <div class="manual-controls">
            ${[1, 2, 3, 4].map((number) => `<button class="button button-secondary" type="button" data-device-command="ROTATE:${number}">Rotate ${number}</button>`).join("")}
            <button class="button button-secondary" type="button" data-device-command="HOME">Home / calibrate</button>
            <button class="button button-secondary" type="button" data-device-command="OPEN_FLAP">Open flap</button>
            <button class="button button-secondary" type="button" data-device-command="CLOSE_FLAP">Close flap</button>
            <button class="button button-danger" type="button" data-device-command="STOP">Stop</button>
          </div>
        </article>
        <article class="card span-6 advanced-only">
          <div class="card-header"><div><h3>${t("dispenser.calibration")}</h3><p class="card-subtitle">Saved on this device; firmware angles are adjusted in the sketch.</p></div></div>
          <div class="form-grid">
            <div class="field"><label>Rotation delay (ms)</label><input type="number" min="300" max="10000" value="${store.data.dispenser.rotationDelay}" data-dispenser-setting="rotationDelay"></div>
            <div class="field"><label>Flap-open time (ms)</label><input type="number" min="500" max="10000" value="${store.data.dispenser.flapDuration}" data-dispenser-setting="flapDuration"></div>
          </div>
          <p class="help-text">Angle changes require firmware calibration so the web settings cannot silently move servos to unsafe positions.</p>
        </article>
        <article class="card span-12 advanced-only">
          <div class="card-header"><div><h3>${t("dispenser.log")}</h3><p class="card-subtitle">Newline-terminated commands and responses.</p></div></div>
          <pre class="serial-log" id="serial-log">${escapeHtml(logMarkup())}</pre>
        </article>
        <article class="card span-12">
          <div class="card-header"><div><h3>Last activity</h3></div></div>
          <p>${last ? `${escapeHtml(last.medicationName)} · compartment ${last.compartment} · ${formatDate(last.timestamp, undefined, { dateStyle: "medium", timeStyle: "short" })}${last.demo ? " · demo" : ""}` : "No successful dispense recorded."}</p>
          <p>${store.data.dispenser.failures.length} failed attempt(s) logged.</p>
        </article>
      </div>
    </section>
  `;
}

export function setupDispenserEvents(refresh) {
  dispenser.addEventListener("log", () => {
    const log = document.getElementById("serial-log");
    if (log) {
      log.textContent = logMarkup();
      log.scrollTop = log.scrollHeight;
    }
  });
  dispenser.addEventListener("disconnect", refresh);
  dispenser.addEventListener("dispense-end", refresh);
}

export async function handleDispenserAction(target, helpers) {
  const action = target.closest("[data-dispenser-action]")?.dataset.dispenserAction;
  const setting = target.closest("[data-dispenser-setting]");
  const command = target.closest("[data-device-command]")?.dataset.deviceCommand;
  try {
    if (action === "connect") {
      await dispenser.connect();
      toast("Pill dispenser connected.");
      helpers.refresh();
      return true;
    }
    if (action === "disconnect") {
      await dispenser.disconnect();
      helpers.refresh();
      return true;
    }
    if (action === "stop") {
      await dispenser.emergencyStop();
      toast("Emergency stop sent.", { type: "error" });
      helpers.refresh();
      return true;
    }
    if (action === "dispense") {
      const medication = store.data.medications.find((item) => item.id === target.closest("[data-medication-id]").dataset.medicationId);
      const logNoArrival = () => {
        store.update((data) => {
          data.dispenser.failures.push({
            id: uid("failure"),
            medicationId: medication.id,
            medicationName: medication.name,
            compartment: medication.compartment,
            timestamp: new Date().toISOString(),
            error: "User reported that the pill did not arrive."
          });
        });
      };
      const offerTakenConfirmation = (event) => {
        store.update((data) => {
          const record = data.dispenser.lastSuccessfulDispense;
          if (record?.id === event.id) record.pillConfirmed = true;
        });
        helpers.confirm({
          title: "Mark medicine as taken?",
          message: "Only confirm after the patient has actually taken the medicine.",
          confirmLabel: "Yes, taken",
          onConfirm: () => document.dispatchEvent(new CustomEvent("memocare:dispenser-taken", { detail: { medicationId: medication.id } }))
        });
      };
      const confirmArrival = (event, retryAvailable) => {
        helpers.confirm({
          title: "Did the pill physically arrive?",
          message: "Inspect the cup or tray. MemoCare has no pill-arrival sensor.",
          confirmLabel: "Yes, pill arrived",
          cancelLabel: "No — possible jam",
          onConfirm: () => offerTakenConfirmation(event),
          onCancel() {
            logNoArrival();
            if (!retryAvailable) {
              toast("Second attempt failed. Stop and inspect the machine; do not run another automatic cycle.", { type: "error", duration: 9000 });
              helpers.refresh();
              return;
            }
            helpers.confirm({
              title: "Possible jam — retry once?",
              message: "Inspect the tray and flap first. Only one controlled retry is offered; it will never start automatically.",
              confirmLabel: "Run one retry",
              cancelLabel: "Stop and inspect",
              dangerous: true,
              async onConfirm() {
                dispenser.retryUsed = true;
                try {
                  const retryEvent = await dispenser.dispense(medication);
                  confirmArrival(retryEvent, false);
                } catch (error) {
                  toast(`Retry failed: ${error.message}. Stop and inspect the machine.`, { type: "error", duration: 9000 });
                  helpers.refresh();
                }
              },
              onCancel() {
                toast("Attempt logged. Inspect the machine before any manual movement.", { type: "error", duration: 8000 });
                helpers.refresh();
              }
            });
          }
        });
      };
      helpers.confirm({
        title: "Confirm physical dispense",
        message: `${medication.name} · ${medication.dosage} · compartment ${medication.compartment} · scheduled ${medication.time}. Watch the machine during the full cycle.`,
        confirmLabel: dispenser.demoMode ? "Run safe demo" : "Dispense once",
        dangerous: !dispenser.demoMode,
        async onConfirm() {
          try {
            const event = await dispenser.dispense(medication);
            confirmArrival(event, true);
          } catch (error) {
            toast(error.message, { type: "error", duration: 8000 });
            helpers.refresh();
          }
        }
      });
      return true;
    }
    if (setting) {
      const key = setting.dataset.dispenserSetting;
      if (key === "demoMode") dispenser.setDemoMode(setting.checked);
      else store.update((data) => { data.dispenser[key] = Number(setting.value); });
      helpers.refresh();
      return true;
    }
    if (command) {
      helpers.confirm({
        title: `Send ${command}?`,
        message: "Manual controls can move the physical mechanism. Watch the machine and keep the emergency stop ready.",
        confirmLabel: "Send command",
        dangerous: command === "OPEN_FLAP",
        async onConfirm() {
          try {
            await dispenser.send(command);
            if (dispenser.demoMode) await dispenser.demoCommand(command);
          } catch (error) {
            toast(error.message, { type: "error" });
          }
        }
      });
      return true;
    }
  } catch (error) {
    toast(error.message, { type: "error", duration: 8000 });
    helpers.refresh();
    return true;
  }
  return false;
}
