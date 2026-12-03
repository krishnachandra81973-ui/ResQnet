/**
 * Chaitanya Google Maps Embed Controller
 * Updates the embedded Google Maps iframe and direct clickable Google Maps link
 * with the decrypted victim coordinates.
 */

export class GoogleMapView {
  constructor(iframeId, linkId) {
    this.iframeId = iframeId;
    this.linkId = linkId;
    this.currentLat = 28.6139;
    this.currentLng = 77.2090;
  }

  updateLocation(lat, lng) {
    if (typeof lat !== 'number' || typeof lng !== 'number') return;
    this.currentLat = lat;
    this.currentLng = lng;

    const embedUrl = `https://maps.google.com/maps?q=${lat},${lng}&z=15&output=embed`;
    const directUrl = `https://www.google.com/maps?q=${lat},${lng}`;

    const iframe = document.getElementById(this.iframeId);
    if (iframe && iframe.src !== embedUrl) {
      iframe.src = embedUrl;
    }

    const link = document.getElementById(this.linkId);
    if (link) {
      link.href = directUrl;
      link.textContent = `Open in Google Maps (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
    }
  }

  reset() {
    this.updateLocation(28.6139, 77.2090);
  }
}
