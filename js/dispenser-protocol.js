export const COMMANDS = Object.freeze({
  ping: () => "PING",
  status: () => "STATUS",
  home: () => "HOME",
  rotate: (compartment) => `ROTATE:${validateCompartment(compartment)}`,
  dispense: (compartment) => `DISPENSE:${validateCompartment(compartment)}`,
  openFlap: () => "OPEN_FLAP",
  closeFlap: () => "CLOSE_FLAP",
  stop: () => "STOP"
});

export function validateCompartment(value) {
  const compartment = Number(value);
  if (![1, 2, 3, 4].includes(compartment)) {
    throw new Error("Compartment must be between 1 and 4.");
  }
  return compartment;
}

export function parseResponse(line) {
  const raw = String(line ?? "").trim();
  if (!raw) return null;
  const [type, ...parts] = raw.split(":");
  const value = parts.join(":");
  const known = ["READY", "BUSY", "ROTATING", "ALIGNED", "FLAP_OPEN", "FLAP_CLOSED", "DISPENSED", "ERROR", "STATUS"];
  return {
    raw,
    type: known.includes(type) ? type : "UNKNOWN",
    value,
    compartment: ["ROTATING", "ALIGNED", "DISPENSED"].includes(type) ? Number(value) : null,
    error: type === "ERROR" ? value || "Unknown device error" : null
  };
}

export function encodeCommand(command) {
  const normalized = String(command ?? "").trim().toUpperCase();
  if (!normalized) throw new Error("A serial command is required.");
  if (/[\r\n]/.test(normalized)) throw new Error("Serial commands cannot contain line breaks.");
  return `${normalized}\n`;
}
