import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { EnvironmentService } from '../../integrations/environment/environment.service';

@Injectable()
export class NotebookSyncGuard implements CanActivate {
  constructor(private readonly environmentService: EnvironmentService) {}

  canActivate(context: ExecutionContext): boolean {
    const expectedToken = this.environmentService.getNotebookSyncToken();
    if (!expectedToken || !expectedToken.trim()) {
      throw new ServiceUnavailableException('Notebook sync is not configured');
    }

    const request = context.switchToHttp().getRequest();
    const headerValue = this.getAuthorizationHeader(request);

    if (!headerValue) {
      throw new UnauthorizedException('Invalid notebook sync token');
    }

    const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
    if (!match) {
      throw new UnauthorizedException('Invalid notebook sync token');
    }

    const providedToken = match[1].trim();
    if (
      !providedToken ||
      !this.tokensMatch(providedToken, expectedToken.trim())
    ) {
      throw new UnauthorizedException('Invalid notebook sync token');
    }

    return true;
  }

  private getAuthorizationHeader(request: any): string | undefined {
    const headers = request?.headers;
    if (!headers) {
      return undefined;
    }

    const raw = headers.authorization ?? headers.Authorization;
    if (Array.isArray(raw)) {
      return typeof raw[0] === 'string' ? raw[0] : undefined;
    }
    return typeof raw === 'string' ? raw : undefined;
  }

  private tokensMatch(provided: string, expected: string): boolean {
    const providedDigest = createHash('sha256')
      .update(provided, 'utf8')
      .digest();
    const expectedDigest = createHash('sha256')
      .update(expected, 'utf8')
      .digest();
    return timingSafeEqual(providedDigest, expectedDigest);
  }
}
