// Error with an HTTP status for the local API. Its own module, so providers.js and
// models.js can both use it without importing each other at load time.
export class ServiceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
