export class RunnerTransportError extends Error {
  constructor(message = 'Runner transport failed') {
    super(message);
    this.name = 'RunnerTransportError';
  }
}

export class OutboxUnavailable extends Error {
  constructor(message = 'Outbox unavailable') {
    super(message);
    this.name = 'OutboxUnavailable';
  }
}
