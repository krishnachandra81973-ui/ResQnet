/**
 * Chaitanya Guardian Live Map (Leaflet)
 * Plots decrypted victim coordinates, breadcrumb trail, and BLE witness relays.
 */

export class GuardianMap {
  constructor(containerId) {
    this.containerId = containerId;
    this.map = null;
    this.victimMarker = null;
    this.witnessMarker = null;
    this.trailPolyline = null;
    this.trailPoints = [];
  }

  init(defaultLat = 28.6139, defaultLng = 77.2090) {
    if (this.map) {
      this.map.invalidateSize();
      return;
    }
    const el = document.getElementById(this.containerId);
    if (!el || typeof window.L === 'undefined') return;

    this.map = window.L.map(this.containerId, {
      zoomControl: true,
      attributionControl: false,
    }).setView([defaultLat, defaultLng], 15);

    window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
    }).addTo(this.map);

    this.trailPolyline = window.L.polyline([], {
      color: '#ef4444',
      weight: 3,
      opacity: 0.85,
      dashArray: '6, 6',
    }).addTo(this.map);
  }

  invalidate() {
    if (this.map) {
      setTimeout(() => this.map.invalidateSize(), 100);
    }
  }

  updateVictimLocation(lat, lng, label = 'Victim Live GPS (AES-GCM Decrypted)') {
    if (!this.map) this.init(lat, lng);
    if (!this.map) return;

    const latLng = [lat, lng];
    this.trailPoints.push(latLng);
    this.trailPolyline.setLatLngs(this.trailPoints);

    const pulseIcon = window.L.divIcon({
      className: 'chaitanya-pulse-marker',
      html: `<div class="relative flex h-5 w-5 items-center justify-center">
               <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-500 opacity-75"></span>
               <span class="relative inline-flex rounded-full h-3.5 w-3.5 bg-red-500 border-2 border-white shadow"></span>
             </div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });

    if (!this.victimMarker) {
      this.victimMarker = window.L.marker(latLng, { icon: pulseIcon }).addTo(this.map);
    } else {
      this.victimMarker.setLatLng(latLng);
    }

    this.victimMarker.bindPopup(
      `<div class="text-xs font-sans text-slate-900">
         <strong>${label}</strong><br/>
         Lat: ${lat.toFixed(5)}, Lng: ${lng.toFixed(5)}
       </div>`
    );

    this.map.panTo(latLng, { animate: true });
  }

  addWitnessMarker(lat, lng) {
    if (!this.map) this.init(lat, lng);
    if (!this.map) return;

    const witnessIcon = window.L.divIcon({
      className: 'chaitanya-witness-marker',
      html: `<div class="relative flex h-5 w-5 items-center justify-center">
               <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
               <span class="relative inline-flex rounded-full h-3.5 w-3.5 bg-amber-400 border-2 border-slate-900 shadow"></span>
             </div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });

    if (!this.witnessMarker) {
      this.witnessMarker = window.L.marker([lat, lng], { icon: witnessIcon }).addTo(this.map);
    } else {
      this.witnessMarker.setLatLng([lat, lng]);
    }

    this.witnessMarker
      .bindPopup(
        `<div class="text-xs font-sans text-slate-900">
           <strong>Blind BLE Witness Relay</strong><br/>
           24-byte encrypted beacon relayed<br/>
           Lat: ${lat.toFixed(5)}, Lng: ${lng.toFixed(5)}
         </div>`
      )
      .openPopup();

    this.map.panTo([lat, lng], { animate: true });
  }

  reset() {
    this.trailPoints = [];
    if (this.trailPolyline) this.trailPolyline.setLatLngs([]);
    if (this.victimMarker && this.map) {
      this.map.removeLayer(this.victimMarker);
      this.victimMarker = null;
    }
    if (this.witnessMarker && this.map) {
      this.map.removeLayer(this.witnessMarker);
      this.witnessMarker = null;
    }
  }
}
