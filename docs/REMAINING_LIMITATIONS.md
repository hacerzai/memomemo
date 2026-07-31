# Remaining limitations

MemoCare is deployable and functional as a static PWA, but several capabilities depend on external setup or hardware and are deliberately not simulated as successful:

- Cloud sign-in requires the project owner’s Firebase web client configuration and enabled providers.
- Authorized patient/caregiver linking, guest-to-cloud migration, health-data sync, and confirmed caregiver alert delivery require a backend with access-control rules. The UI does not claim these occurred.
- Weather requires a weather provider and user consent; the orientation screen remains useful without it.
- Speech recognition, Urdu/Hindi voices, notifications, Web Serial, camera, and share APIs vary by browser/OS.
- Leaflet and live OpenStreetMap tiles require connectivity; saved place names/addresses remain readable offline.
- Web Serial is primarily supported on Chromium desktop browsers and requires HTTPS/localhost plus a user-selected device.
- The firmware could not be physically validated without the target board, servos, calibrated mechanics, and external power supply. Follow the bench checklist before loading pills.
- The prototype has no pill identity, presence, jam, weight, or tray-position sensor.
- Legacy face recognition depends on a browser-loaded face-api library and local model files; accuracy is not guaranteed and it is not identity authentication.
- The service worker provides local app-shell/read-only availability, not encrypted multi-device offline synchronization.
- Translation coverage prioritizes navigation, critical controls, core errors, safety states, and main actions; user-entered medicine/person content is never auto-translated.
