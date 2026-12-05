export class TLBRuntimeError extends Error {
    public readonly details?: unknown;
    constructor(message: string, details?: unknown) {
        super(message);
        this.name = 'TLBRuntimeError';
        this.details = details;
    }
}

export class DecodeLimitError extends TLBRuntimeError {}

export class TLBSchemaError extends TLBRuntimeError {}

export class TLBDataError extends TLBRuntimeError {}

export class UnknownKindError extends TLBDataError {}
