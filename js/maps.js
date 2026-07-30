import { store } from "./storage.js";
import { escapeHtml, uid } from "./utils.js";
import { toast } from "./notifications.js";
import { t } from "./i18n.js";

const LEAFLET_VERSION = "1.9.4";
const LEAFLET_CSS = `https://unpkg.com/leaflet@${LEAFLET_VERSION}/dist/leaflet.css`;
const LEAFLET_JS = `https://unpkg.com/leaflet@${LEAFLET_VERSION}/dist/leaflet.js`;

class MapService extends EventTarget {
  constructor() {
    super();
    this.map = null;
    this.userMarker = null;
    this.placeMarkers = [];
    this.position = null;
    this.watchId = null;
    this.state = "idle";
    this.containerId = "";
  }

  emit(state, detail = {}) {
    this.state = state;
    this.dispatchEvent(new CustomEvent("state", { detail: { state, position: this.position, ...detail } }));
  }

  async loadLeaflet() {
    if (globalThis.L) return globalThis.L;
    if (!document.querySelector(`link[href="${LEAFLET_CSS}"]`)) {
      const stylesheet = document.createElement("link");
      stylesheet.rel = "stylesheet";
      stylesheet.href = LEAFLET_CSS;
      stylesheet.integrity = "sha256-p4NxAoJBhIINfQ3ynhMZq68mK+bYWZp3p0VP1lfxgg0=";
      stylesheet.crossOrigin = "";
      document.head.append(stylesheet);
    }
    await new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${LEAFLET_JS}"]`);
      if (existing) {
        existing.addEventListener("load", resolve, { once: true });
        existing.addEventListener("error", reject, { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = LEAFLET_JS;
      script.integrity = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
      script.crossOrigin = "";
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        reject(new Error("The map library could not be loaded."));
      };
      document.head.append(script);
    });
    return globalThis.L;
  }

  async init(containerId = "safe-map") {
    this.containerId = containerId;
    const container = document.getElementById(containerId);
    if (!container) return;
    this.emit("loading");
    try {
      const L = await this.loadLeaflet();
      if (!document.getElementById(containerId)) return;
      this.map?.remove();
      this.map = L.map(containerId, { zoomControl: true }).setView([28.6139, 77.2090], 11);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      }).addTo(this.map);
      this.renderPlaces();
      this.emit("ready");
      setTimeout(() => this.map?.invalidateSize(), 100);
    } catch (error) {
      console.error("MemoCare map load:", error);
      this.emit("error", { message: "The online map could not load. Saved addresses are still available." });
    }
  }

  renderPlaces() {
    if (!this.map || !globalThis.L) return;
    this.placeMarkers.forEach((marker) => marker.remove());
    this.placeMarkers = store.data.safePlaces
      .filter((place) => Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng)))
      .map((place) => globalThis.L.marker([Number(place.lat), Number(place.lng)])
        .addTo(this.map)
        .bindPopup(`<strong>${escapeHtml(place.name)}</strong><br>${escapeHtml(place.address || place.type || "")}`));
  }

  locationOptions() {
    return { enableHighAccuracy: true, timeout: 12000, maximumAge: 30_000 };
  }

  async requestPosition() {
    if (!navigator.geolocation) {
      this.emit("unavailable", { message: "Location is not supported by this browser." });
      throw new Error("Location is not supported by this browser.");
    }
    this.emit("locating");
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition((position) => {
        this.position = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy,
          timestamp: position.timestamp
        };
        this.showPosition();
        this.emit("located");
        resolve(this.position);
      }, (error) => {
        const state = error.code === error.PERMISSION_DENIED ? "denied" :
          error.code === error.TIMEOUT ? "timeout" : "unavailable";
        const messages = {
          denied: "Location permission was denied. You can add an address manually.",
          timeout: "Location took too long. Move near a window and try again.",
          unavailable: "Your location is currently unavailable."
        };
        this.emit(state, { message: messages[state] });
        reject(new Error(messages[state]));
      }, this.locationOptions());
    });
  }

  showPosition() {
    if (!this.map || !this.position || !globalThis.L) return;
    const point = [this.position.lat, this.position.lng];
    if (!this.userMarker) {
      this.userMarker = globalThis.L.circleMarker(point, {
        radius: 10,
        color: "#ffffff",
        weight: 4,
        fillColor: "#1565c0",
        fillOpacity: 1
      }).addTo(this.map).bindPopup("Your current position");
    } else this.userMarker.setLatLng(point);
    this.map.setView(point, 16);
  }

  enableContinuous(enabled) {
    if (!enabled) {
      if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
      store.update((data) => { data.settings.continuousLocation = false; });
      this.emit("sharing-stopped");
      return;
    }
    if (!navigator.geolocation) throw new Error("Location is not supported.");
    if (this.watchId !== null) return;
    this.watchId = navigator.geolocation.watchPosition((position) => {
      this.position = {
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy: position.coords.accuracy,
        timestamp: position.timestamp
      };
      this.showPosition();
      this.emit("sharing");
    }, (error) => {
      this.enableContinuous(false);
      this.emit("error", { message: error.message });
    }, this.locationOptions());
    store.update((data) => { data.settings.continuousLocation = true; });
    this.emit("sharing");
  }

  addPlace(place) {
    const normalized = {
      id: place.id || uid("place"),
      name: String(place.name || "").trim().slice(0, 120),
      type: String(place.type || "other").slice(0, 60),
      address: String(place.address || "").trim().slice(0, 500),
      lat: place.lat === "" ? null : Number(place.lat),
      lng: place.lng === "" ? null : Number(place.lng),
      phone: String(place.phone || "").trim().slice(0, 40),
      notes: String(place.notes || "").trim().slice(0, 500)
    };
    if (!normalized.name || !normalized.address) throw new Error("Place name and address are required.");
    if ((normalized.lat !== null && !Number.isFinite(normalized.lat)) || (normalized.lng !== null && !Number.isFinite(normalized.lng))) {
      throw new Error("Latitude and longitude must be valid numbers.");
    }
    store.update((data) => {
      const index = data.safePlaces.findIndex((item) => item.id === normalized.id);
      if (index >= 0) data.safePlaces[index] = normalized;
      else data.safePlaces.push(normalized);
    });
    this.renderPlaces();
    return normalized;
  }

  directionsUrl(place) {
    if (Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng))) {
      return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${place.lat},${place.lng}`)}`;
    }
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(place.address)}`;
  }

  shareLocation() {
    if (!this.position) throw new Error("Request your current location first.");
    const url = `https://www.openstreetmap.org/?mlat=${encodeURIComponent(this.position.lat)}&mlon=${encodeURIComponent(this.position.lng)}#map=17/${encodeURIComponent(this.position.lat)}/${encodeURIComponent(this.position.lng)}`;
    if (navigator.share) return navigator.share({ title: "My current location", text: "Shared from MemoCare", url });
    return navigator.clipboard.writeText(url).then(() => toast("Location link copied."));
  }

  cleanup() {
    this.enableContinuous(false);
    this.map?.remove();
    this.map = null;
    this.userMarker = null;
    this.placeMarkers = [];
  }
}

export const maps = new MapService();

maps.addEventListener("state", (event) => {
  const status = document.getElementById("map-status");
  const messages = {
    loading: "Loading the map…",
    ready: "Map ready. Location has not been requested.",
    locating: "Requesting your current location…",
    located: "Current location shown with your permission.",
    denied: event.detail.message || t("location.denied"),
    timeout: event.detail.message || "Location request timed out. Try again.",
    unavailable: event.detail.message || t("location.unavailable"),
    sharing: "Continuous location sharing is active while this page is open.",
    "sharing-stopped": "Continuous location sharing is off.",
    error: event.detail.message || "The map could not load."
  };
  if (status) status.textContent = messages[event.detail.state] || event.detail.state;
  if (event.detail.state === "error" && !maps.map) {
    const container = document.getElementById(maps.containerId);
    if (container) container.innerHTML = '<div class="error-state"><p>The online map could not load. Saved addresses remain available.</p><button class="button button-secondary" type="button" data-place-action="retry-map">Retry map</button></div>';
  }
});

export function placeForm(place = {}) {
  const value = (key) => escapeHtml(place[key] ?? "");
  return `
    <div class="form-grid">
      <div class="field"><label for="place-name">${t("common.name")}</label><input id="place-name" name="name" value="${value("name")}" placeholder="Home" required></div>
      <div class="field"><label for="place-type">Type</label><select id="place-type" name="type">
        ${["home", "hospital", "pharmacy", "relative", "police", "other"].map((type) => `<option value="${type}" ${place.type === type ? "selected" : ""}>${type}</option>`).join("")}
      </select></div>
      <div class="field field-full"><label for="place-address">Address</label><textarea id="place-address" name="address" required>${value("address")}</textarea></div>
      <div class="field"><label for="place-lat">Latitude (optional)</label><input id="place-lat" name="lat" type="number" step="any" value="${value("lat")}"></div>
      <div class="field"><label for="place-lng">Longitude (optional)</label><input id="place-lng" name="lng" type="number" step="any" value="${value("lng")}"></div>
      <div class="field"><label for="place-phone">Phone (optional)</label><input id="place-phone" name="phone" type="tel" value="${value("phone")}"></div>
      <div class="field"><label for="place-notes">${t("common.notes")}</label><input id="place-notes" name="notes" value="${value("notes")}"></div>
    </div>
    <input type="hidden" name="id" value="${value("id")}">
    <button class="button button-secondary" type="button" data-place-use-current>Use my current coordinates</button>
  `;
}

function placeCard(place) {
  return `
    <article class="card">
      <div class="card-header"><div><span class="status-pill status-info">${escapeHtml(place.type)}</span><h3>${escapeHtml(place.name)}</h3></div></div>
      <p>${escapeHtml(place.address)}</p>
      <div class="row-actions">
        <a class="button button-primary button-small" href="${maps.directionsUrl(place)}" target="_blank" rel="noopener">Directions</a>
        ${place.phone ? `<a class="button button-secondary button-small" href="tel:${escapeHtml(place.phone)}">Call</a>` : ""}
        <button class="button button-secondary button-small" type="button" data-place-action="edit" data-place-id="${place.id}">${t("common.edit")}</button>
        <button class="button button-ghost button-small" type="button" data-place-action="delete" data-place-id="${place.id}">${t("common.delete")}</button>
      </div>
    </article>
  `;
}

export function placesPage() {
  return `
    <section class="page-section">
      <div class="page-intro">
        <div><p class="eyebrow">Location with permission</p><h2>${t("places.title")}</h2><p>MemoCare does not provide professional emergency tracking. Location is used only after you ask.</p></div>
        <div class="page-actions"><button class="button button-primary" type="button" data-place-action="add">${t("places.add")}</button><button class="button button-secondary" type="button" data-place-action="locate">${t("emergency.locate")}</button></div>
      </div>
      <div class="dashboard-grid">
        <div class="card span-8 map-shell"><p id="map-status" class="help-text" role="status" aria-live="polite">Loading the map…</p><div id="safe-map" class="map-state"><p>Loading the map…</p></div></div>
        <article class="card span-4">
          <div class="card-header"><div><h3>Location sharing</h3><p class="card-subtitle">Off by default.</p></div><span class="status-pill ${store.data.settings.continuousLocation ? "status-warning" : "status-safe"}">${store.data.settings.continuousLocation ? "Active" : "Off"}</span></div>
          <p>Continuous updates are only enabled when you turn this switch on.</p>
          <label class="setting-row"><span><strong>Continuous location</strong><small>Keep updating while this page is open.</small></span><input type="checkbox" role="switch" data-place-sharing ${store.data.settings.continuousLocation ? "checked" : ""}></label>
          <button class="button button-secondary button-block" type="button" data-place-action="share">${t("emergency.share")}</button>
        </article>
      </div>
      <div class="safe-place-grid">
        ${store.data.safePlaces.length ? store.data.safePlaces.map(placeCard).join("") : '<div class="empty-state"><p>No safe places saved yet.</p></div>'}
      </div>
    </section>
  `;
}

export async function handleMapAction(target, helpers) {
  const action = target.closest("[data-place-action]")?.dataset.placeAction;
  if (action === "locate") {
    try { await maps.requestPosition(); } catch (error) { toast(error.message, { type: "error" }); }
    return true;
  }
  if (action === "retry-map") {
    await maps.init("safe-map");
    return true;
  }
  if (action === "share") {
    try {
      if (!maps.position) await maps.requestPosition();
      await maps.shareLocation();
    } catch (error) { toast(error.message, { type: "error" }); }
    return true;
  }
  if (action === "add" || action === "edit") {
    const id = target.closest("[data-place-id]")?.dataset.placeId;
    const place = store.data.safePlaces.find((item) => item.id === id) ?? {};
    helpers.openForm({
      eyebrow: "Safe place",
      title: action === "add" ? "Add safe place" : "Edit safe place",
      body: placeForm(place),
      submitLabel: "Save place",
      onSubmit(form) {
        maps.addPlace(Object.fromEntries(new FormData(form)));
        toast("Safe place saved.");
        helpers.refresh();
      }
    });
    return true;
  }
  if (target.closest("[data-place-use-current]")) {
    try {
      const position = maps.position ?? await maps.requestPosition();
      document.getElementById("place-lat").value = position.lat;
      document.getElementById("place-lng").value = position.lng;
    } catch (error) { toast(error.message, { type: "error" }); }
    return true;
  }
  if (action === "delete") {
    const id = target.closest("[data-place-id]").dataset.placeId;
    const place = store.data.safePlaces.find((item) => item.id === id);
    helpers.confirm({
      title: "Delete safe place?",
      message: place?.name ?? "This saved place",
      confirmLabel: "Delete",
      dangerous: true,
      onConfirm() {
        store.update((data) => { data.safePlaces = data.safePlaces.filter((item) => item.id !== id); });
        helpers.refresh();
      }
    });
    return true;
  }
  const sharing = target.closest("[data-place-sharing]");
  if (sharing) {
    try { maps.enableContinuous(sharing.checked); } catch (error) { toast(error.message, { type: "error" }); }
    helpers.refresh();
    return true;
  }
  return false;
}
