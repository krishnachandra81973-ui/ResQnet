/**
 * ResQnet Nearest Safe Places UI Controller
 * Queries /api/safe-places?lat=...&lng=... and renders Police Stations,
 * Hospitals, Clinics, Fire Stations & Pharmacies inside #view-live.
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHttpUrl(url) {
  try {
    const parsed = new URL(String(url || ''), window.location.origin);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch (_) {}
  return '#';
}

export function sanitizeTelHref(phone) {
  const cleaned = String(phone || '').replace(/[^\d+]/g, '');
  return cleaned ? `tel:${cleaned}` : '';
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export class SafePlacesController {
  constructor({ apiBase = '', onShowOnMap } = {}) {
    this.apiBase = String(apiBase || '').replace(/\/$/, '');
    this.onShowOnMap = onShowOnMap || (() => {});
    this.places = [];
    this.source = '';
    this.filter = 'all';
    this.lastCenter = null;
    this.isLoading = false;
    this.lastError = null;
    this.inFlightPromise = null;
  }

  setFilter(filter) {
    this.filter = ['all', 'police', 'medical'].includes(filter) ? filter : 'all';
    this.render();
  }

  shouldRefreshForLocation(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    if (!this.lastCenter) return true;
    return haversineMeters(this.lastCenter.lat, this.lastCenter.lng, lat, lng) > 150;
  }

  async load(lat, lng, { force = false } = {}) {
    const numLat = Number(lat);
    const numLng = Number(lng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) return;
    if (!force && !this.shouldRefreshForLocation(numLat, numLng) && (this.places.length > 0 || this.isLoading)) {
      return;
    }

    this.lastCenter = { lat: numLat, lng: numLng };
    this.isLoading = true;
    this.lastError = null;
    this.setStatus('Searching nearby...', 'loading');
    this.render();

    const url = `${this.apiBase}/api/safe-places?lat=${encodeURIComponent(numLat.toFixed(6))}&lng=${encodeURIComponent(numLng.toFixed(6))}&radius=5000`;

    try {
      const res = await fetch(url, { credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Lookup failed (${res.status})`);
      }
      this.places = Array.isArray(data.places) ? data.places : [];
      this.source = data.source || 'openstreetmap';
      this.isLoading = false;
      this.lastError = null;
      this.setStatus(
        this.places.length ? `${this.places.length} Nearby Found` : 'No results in 5 km',
        this.places.length ? 'ready' : 'empty'
      );
      this.render();
    } catch (err) {
      this.isLoading = false;
      this.lastError = err?.message || 'Unable to load safe places';
      this.setStatus('Lookup unavailable — retry', 'error');
      this.render();
    }
  }

  setStatus(text, mode = 'idle') {
    const badge = document.getElementById('safe-places-status');
    if (!badge) return;
    badge.textContent = text;
    const base = 'px-2.5 py-1 rounded-full text-[11px] font-mono border ';
    if (mode === 'ready') {
      badge.className = base + 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35';
    } else if (mode === 'error') {
      badge.className = base + 'bg-rose-500/25 text-rose-100 border-rose-300/45';
    } else if (mode === 'loading') {
      badge.className = base + 'bg-amber-500/20 text-amber-200 border-amber-300/40';
    } else {
      badge.className = base + 'bg-white/15 text-rose-100 border-rose-200/30';
    }
  }

  getFilteredPlaces() {
    if (this.filter === 'police') {
      return this.places.filter((p) => p.category === 'police');
    }
    if (this.filter === 'medical') {
      return this.places.filter((p) => ['hospital', 'clinic', 'pharmacy'].includes(p.category));
    }
    return this.places;
  }

  render() {
    const listEl = document.getElementById('safe-places-list');
    if (!listEl) return;

    document.querySelectorAll('.safe-places-filter-btn').forEach((btn) => {
      const active = btn.dataset.filter === this.filter;
      btn.className =
        'safe-places-filter-btn min-h-[32px] px-3 py-1 rounded-full text-[11px] font-semibold border transition ' +
        (active
          ? 'bg-gradient-to-r from-rose-500 to-pink-600 text-white border-rose-300/50 shadow-sm'
          : 'bg-white/10 text-rose-100/90 border-rose-200/25 hover:bg-white/20');
    });

    if (this.isLoading && !this.places.length) {
      listEl.innerHTML = `
        <div class="col-span-full grid grid-cols-1 md:grid-cols-2 gap-3">
          <div class="glass-sub rounded-2xl p-4 animate-pulse space-y-2">
            <div class="h-4 w-2/3 rounded bg-white/15"></div>
            <div class="h-3 w-1/2 rounded bg-white/10"></div>
          </div>
          <div class="glass-sub rounded-2xl p-4 animate-pulse space-y-2">
            <div class="h-4 w-2/3 rounded bg-white/15"></div>
            <div class="h-3 w-1/2 rounded bg-white/10"></div>
          </div>
        </div>`;
      return;
    }

    if (this.lastError && !this.places.length) {
      listEl.innerHTML = `
        <div class="col-span-full glass-sub rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="text-xs text-rose-100">
            Could not fetch nearby safe places (${escapeHtml(this.lastError)}).
          </div>
          <button type="button" data-retry-safe-places="true" class="min-h-[36px] px-3.5 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 border border-rose-200/35 text-white text-xs font-semibold transition shrink-0">
            Retry Lookup
          </button>
        </div>`;
      listEl.querySelector('[data-retry-safe-places]')?.addEventListener('click', () => {
        if (this.lastCenter) {
          void this.load(this.lastCenter.lat, this.lastCenter.lng, { force: true });
        }
      });
      return;
    }

    const items = this.getFilteredPlaces();
    if (!items.length) {
      listEl.innerHTML = `
        <div class="col-span-full glass-sub rounded-2xl p-4 text-xs text-rose-100/90 font-mono">
          ${this.lastCenter ? 'No matching safe places found within 5 km for this filter.' : 'Waiting for GPS coordinates to look up nearby police stations & hospitals...'}
        </div>`;
      return;
    }

    listEl.innerHTML = items
      .map((place, idx) => {
        const isPolice = place.category === 'police';
        const badgeClass = isPolice
          ? 'bg-sky-500/25 text-sky-100 border-sky-300/45'
          : 'bg-rose-500/25 text-rose-100 border-rose-300/40';
        const catLabel = escapeHtml(place.categoryLabel || place.category || 'Safe Place');
        const name = escapeHtml(place.name || catLabel);
        const distText = escapeHtml(
          place.distanceText ||
            (Number.isFinite(Number(place.distanceMeters))
              ? `${Math.round(Number(place.distanceMeters))} m`
              : '')
        );
        const address = escapeHtml(
          place.address ||
            (Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng))
              ? `${Number(place.lat).toFixed(4)}, ${Number(place.lng).toFixed(4)}`
              : '')
        );
        const mapsUrl = sanitizeHttpUrl(
          place.mapsUrl ||
            `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${place.lat},${place.lng}`)}`
        );
        const telHref = sanitizeTelHref(place.phone);

        return `
          <div class="glass-sub rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between gap-3">
            <div class="space-y-1.5">
              <div class="flex items-start justify-between gap-2">
                <div class="font-bold text-xs sm:text-sm text-white leading-snug">${name}</div>
                ${distText ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/35 shrink-0">${distText}</span>` : ''}
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold border ${badgeClass}">${catLabel}</span>
                ${telHref ? `<a href="${escapeHtml(telHref)}" class="px-2 py-0.5 rounded-full text-[10px] font-mono bg-white/10 hover:bg-white/20 text-rose-100 border border-rose-200/25 transition">${escapeHtml(place.phone)}</a>` : ''}
              </div>
              ${address ? `<p class="text-[11px] text-rose-100/85 leading-relaxed">${address}</p>` : ''}
            </div>
            <div class="flex flex-wrap items-center gap-2 pt-1">
              <a href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener noreferrer"
                class="min-h-[34px] px-3 py-1.5 rounded-xl bg-gradient-to-r from-rose-500 to-pink-600 hover:brightness-110 text-white text-[11px] font-bold transition inline-flex items-center gap-1">
                Directions
              </a>
              <button type="button" data-place-index="${idx}"
                class="btn-show-safe-place min-h-[34px] px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 border border-rose-200/35 text-white text-[11px] font-semibold transition">
                Show on Map
              </button>
            </div>
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('.btn-show-safe-place').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-place-index'));
        const place = items[i];
        if (place) {
          this.onShowOnMap(place);
        }
      });
    });
  }
}
