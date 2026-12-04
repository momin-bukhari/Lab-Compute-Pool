import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';

/**
 * Normalises successful response envelopes.
 *
 * At the moment the API returns plain objects from its handlers, which is what
 * the worker contract expects (for example the claim response must be the job
 * spec itself, not a wrapper). This interceptor is therefore intentionally a
 * pass-through: it exists as the single place where a future envelope, request
 * id or timing header would be added, without touching every controller.
 *
 * It performs no transformation so that the worker-facing response shapes stay
 * byte-for-byte compatible with worker/internal/api/client.go.
 */
@Injectable()
export class ResponseEnvelopeInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle();
  }
}
