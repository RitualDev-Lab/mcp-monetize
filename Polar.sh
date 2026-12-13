```typescript
/**
 * Polar.sh Webhook & License Verification Adapter
 * 
 * This module provides integration with Polar.sh for:
 * 1. Webhook event processing (subscription lifecycle, license issuance)
 * 2. License verification via Polar's API
 * 3. Entitlement management for MCP monetized servers
 */

import crypto from 'crypto';
import { EventEmitter } from 'events';

// ============================================================================
// Types & Interfaces
// ============================================================================

export interface PolarConfig {
  /** Polar API base URL (default: https://api.polar.sh) */
  apiUrl?: string;
  /** Polar API token for server-to-server communication */
  apiToken: string;
  /** Webhook secret for signature verification */
  webhookSecret: string;
  /** Product ID for license verification */
  productId?: string;
  /** Organization ID for scoped queries */
  organizationId?: string;
  /** Timeout for API requests in milliseconds (default: 10000) */
  timeout?: number;
  /** Maximum retry attempts for failed API calls (default: 3) */
  maxRetries?: number;
  /** Retry delay in milliseconds (default: 1000) */
  retryDelay?: number;
}

export interface License {
  /** Unique license identifier */
  id: string;
  /** Customer email associated with the license */
  customerEmail: string;
  /** Product ID this license is for */
  productId: string;
  /** License status */
  status: LicenseStatus;
  /** ISO 8601 timestamp when license was created */
  createdAt: string;
  /** ISO 8601 timestamp when license expires, or null if perpetual */
  expiresAt: string | null;
  /** Number of active seats */
  seats: number;
  /** Additional metadata */
  metadata: Record<string, unknown>;
}

export enum LicenseStatus {
  ACTIVE = 'active',
  EXPIRED = 'expired',
  CANCELLED = 'cancelled',
  PENDING = 'pending',
  SUSPENDED = 'suspended',
}

export interface WebhookEvent {
  /** Unique event ID */
  id: string;
  /** Event type */
  type: WebhookEventType;
  /** ISO 8601 timestamp when event occurred */
  createdAt: string;
  /** Event payload */
  data: WebhookEventData;
  /** Webhook signature for verification */
  signature?: string;
}

export enum WebhookEventType {
  LICENSE_CREATED = 'license.created',
  LICENSE_UPDATED = 'license.updated',
  LICENSE_REVOKED = 'license.revoked',
  SUBSCRIPTION_CREATED = 'subscription.created',
  SUBSCRIPTION_UPDATED = 'subscription.updated',
  SUBSCRIPTION_CANCELLED = 'subscription.cancelled',
  SUBSCRIPTION_EXPIRED = 'subscription.expired',
  PAYMENT_SUCCEEDED = 'payment.succeeded',
  PAYMENT_FAILED = 'payment.failed',
  CUSTOMER_CREATED = 'customer.created',
  CUSTOMER_UPDATED = 'customer.updated',
}

export interface WebhookEventData {
  /** License object (for license events) */
  license?: License;
  /** Subscription object (for subscription events) */
  subscription?: Subscription;
  /** Payment object (for payment events) */
  payment?: Payment;
  /** Customer object (for customer events) */
  customer?: Customer;
  /** Additional event-specific data */
  [key: string]: unknown;
}

export interface Subscription {
  id: string;
  customerId: string;
  productId: string;
  status: SubscriptionStatus;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  createdAt: string;
  updatedAt: string;
}

export enum SubscriptionStatus {
  ACTIVE = 'active',
  TRIALING = 'trialing',
  PAST_DUE = 'past_due',
  CANCELLED = 'cancelled',
  INCOMPLETE = 'incomplete',
  INCOMPLETE_EXPIRED = 'incomplete_expired',
  UNPAID = 'unpaid',
  PAUSED = 'paused',
}

export interface Payment {
  id: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  createdAt: string;
  metadata: Record<string, unknown>;
}

export enum PaymentStatus {
  SUCCEEDED = 'succeeded',
  FAILED = 'failed',
  PENDING = 'pending',
  REFUNDED = 'refunded',
}

export interface Customer {
  id: string;
  email: string;
  name?: string;
  createdAt: string;
  metadata: Record<string, unknown>;
}

export interface VerificationResult {
  /** Whether the license is valid */
  valid: boolean;
  /** License details if valid */
  license?: License;
  /** Error message if invalid */
  error?: string;
  /** ISO 8601 timestamp of verification */
  verifiedAt: string;
}

export interface WebhookVerificationResult {
  /** Whether the webhook signature is valid */
  valid: boolean;
  /** Parsed event if valid */
  event?: WebhookEvent;
  /** Error message if invalid */
  error?: string;
}

// ============================================================================
// Polar Adapter Class
// ============================================================================

export class PolarAdapter extends EventEmitter {
  private config: Required<PolarConfig>;
  private apiClient: PolarApiClient;
  private licenseCache: Map<string, { license: License; cachedAt: number }>;
  private cacheTTL: number;

  constructor(config: PolarConfig) {
    super();
    
    this.config = {
      apiUrl: config.apiUrl || 'https://api.polar.sh',
      apiToken: config.apiToken,
      webhookSecret: config.webhookSecret,
      productId: config.productId || '',
      organizationId: config.organizationId || '',
      timeout: config.timeout || 10000,
      maxRetries: config.maxRetries || 3,
      retryDelay: config.retryDelay || 1000,
    };

    this.apiClient = new PolarApiClient(this.config);
    this.licenseCache = new Map();
    this.cacheTTL = 60000; // 1 minute cache

    // Periodically clean up expired cache entries
    setInterval(() => this.cleanupCache(), 300000); // Every 5 minutes
  }

  /**
   * Verify a webhook signature from Polar.sh
   * 
   * @param payload - Raw request body as string
   * @param signature - The 'x-polar-signature' header value
   * @returns Verification result with parsed event if valid
   */
  async verifyWebhook(
    payload: string,
    signature: string
  ): Promise<WebhookVerificationResult> {
    try {
      const isValid = this.verifySignature(payload, signature);
      
      if (!isValid) {
        return {
          valid: false,
          error: 'Invalid webhook signature',
        };
      }

      const event = this.parseWebhookEvent(payload);
      
      if (!event) {
        return {
          valid: false,
          error: 'Failed to parse webhook event',
        };
      }

      // Emit event for external listeners
      this.emit('webhook', event);
      this.emit(event.type, event);

      return {
        valid: true,
        event,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return {
        valid: false,
        error: message,
      };
    }
  }

  /**
   * Verify a license by its ID
   * 
   * @param licenseId - The license identifier to verify
   * @param options - Verification options
   * @returns Verification result
   */
  async verifyLicense(
    licenseId: string,
    options: {
      /** Force cache bypass */
      forceRefresh?: boolean;
      /** Customer email for additional validation */
      customerEmail?: string;
    } = {}
  ): Promise<VerificationResult> {
    const { forceRefresh = false, customerEmail } = options;

    // Check cache first
    if (!forceRefresh) {
      const cached = this.licenseCache.get(licenseId);
      if (cached && Date.now() - cached.cachedAt < this.cacheTTL) {
        // Validate customer email if provided
        if (customerEmail && cached.license.customerEmail !== customerEmail) {
          return {
            valid: false,
            error: 'Customer email mismatch',
            verifiedAt: new Date().toISOString(),
          };
        }
        return {
          valid: true,
          license: cached.license,
          verifiedAt: new Date().toISOString(),
        };
      }
    }

    try {
      const license = await this.apiClient.getLicense(licenseId);

      // Validate license status
      if (license.status !== LicenseStatus.ACTIVE) {
        return {
          valid: false,
          error: `License is ${license.status}`,
          verifiedAt: new Date().toISOString(),
        };
      }

      // Check expiration
      if (license.expiresAt) {
        const expiresAt = new Date(license.expiresAt);
        if (expiresAt.getTime() < Date.now()) {
          return {
            valid: false,
            error: 'License has expired',
            verifiedAt: new Date().toISOString(),
          };
        }
      }

      // Validate customer email if provided
      if (customerEmail && license.customerEmail !== customerEmail) {
        return {
          valid: false,
          error: 'Customer email mismatch',
          verifiedAt: new Date().toISOString(),
        };
      }

      // Cache the result
      this.licenseCache.set(licenseId, {
        license,
        cachedAt: Date.now(),
      });

      return {
        valid: true,
        license,
        verifiedAt: new Date().toISOString(),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return {
        valid: false,
        error: message,
        verifiedAt: new Date().toISOString(),
      };
    }
  }

  /**
   * Verify a license by customer email
   * 
   * @param customerEmail - The customer's email address
   * @param options - Verification options
   * @returns Verification result
   */
  async verifyLicenseByEmail(
    customerEmail: string,
    options: {
      /** Product ID to filter by (defaults to configured product) */
      productId?: string;
      /** Force cache bypass */
      forceRefresh?: boolean;
    } = {}
  ): Promise<VerificationResult> {
    const { productId = this.config.productId, forceRefresh = false } = options;

    try {
      const licenses = await this.apiClient.getLicensesByCustomer(
        customerEmail,
        productId
      );

      // Find active license
      const activeLicense = licenses.find(
        (l) => l.status === LicenseStatus.ACTIVE && (!l.expiresAt || new Date(l.expiresAt).getTime() > Date.now())
      );

      if (!activeLicense) {
        return {
          valid: false,
          error: 'No active license found for this customer',
          verifiedAt: new Date().toISOString(),
        };
      }

      // Cache the result
      this.licenseCache.set(activeLicense.id, {
        license: activeLicense,
        cachedAt: Date.now(),
      });

      return {
        valid: true,
        license: activeLicense,
        verifiedAt: new Date().toISOString(),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return {
        valid: false,
        error: message,
        verifiedAt: new Date().toISOString(),
      };
    }
  }

  /**
   * Revoke a license
   * 
   * @param licenseId - The license ID to revoke
   * @param reason - Reason for revocation
   * @returns Success status
   */
  async revokeLicense(
    licenseId: string,
    reason: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      await this.apiClient.revokeLicense(licenseId, reason);
      
      // Invalidate cache
      this.licenseCache.delete(licenseId);
      
      this.emit('license:revoked', { licenseId, reason });
      
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: message };
    }
  }

  /**
   * Get license details
   * 
   * @param licenseId - The license ID
   * @returns License details or null if not found
   */
  async getLicense(licenseId: string): Promise<License | null> {
    try {
      return await this.apiClient.getLicense(licenseId);
    } catch {
      return null;
    }
  }

  /**
   * List all licenses for the configured product
   * 
   * @param options - Query options
   * @returns Array of licenses
   */
  async listLicenses(
    options: {
      status?: LicenseStatus;
      limit?: number;
      cursor?: string;
    } = {}
  ): Promise<{ licenses: License[]; hasMore: boolean; nextCursor?: string }> {
    try {
      return await this.apiClient.listLicenses({
        productId: this.config.productId,
        status: options.status,
        limit: options.limit || 50,
        cursor: options.cursor,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to list licenses: ${message}`);
    }
  }

  /**
   * Handle a webhook event and update internal state
   * 
   * @param event - The parsed webhook event
   * @returns Processing result
   */
  async handleWebhookEvent(event: WebhookEvent): Promise<{ processed: boolean; error?: string }> {
    try {
      switch (event.type) {
        case WebhookEventType.LICENSE_CREATED:
        case WebhookEventType.LICENSE_UPDATED:
          if (event.data.license) {
            this.licenseCache.set(event.data.license.id, {
              license: event.data.license,
              cachedAt: Date.now(),
            });
            this.emit('license:updated', event.data.license);
          }
          break;

        case WebhookEventType.LICENSE_REVOKED:
          if (event.data.license) {
            this.licenseCache.delete(event.data.license.id);
            this.emit('license:revoked', event.data.license);
          }
          break;

        case WebhookEventType.SUBSCRIPTION_CREATED:
        case WebhookEventType.SUBSCRIPTION_UPDATED:
          this.emit('subscription:updated', event.data.subscription);
          break;

        case WebhookEventType.SUBSCRIPTION_CANCELLED:
        case WebhookEventType.SUBSCRIPTION_EXPIRED:
          this.emit('subscription:cancelled', event.data.subscription);
          break;

        case WebhookEventType.PAYMENT_SUCCEEDED:
          this.emit('payment:succeeded', event.data.payment);
          break;

        case WebhookEventType.PAYMENT_FAILED:
          this.emit('payment:failed', event.data.payment);
          break;

        case WebhookEventType.CUSTOMER_CREATED:
        case WebhookEventType.CUSTOMER_UPDATED:
          this.emit('customer:updated', event.data.customer);
          break;

        default:
          this.emit('webhook:unknown', event);
      }

      return { processed: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { processed: false, error: message };
    }
  }

  /**
   * Clear the license cache
   */
  clearCache(): void {
    this.licenseCache.clear();
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): { size: number; entries: Array<{ licenseId: string; cachedAt: number }> } {
    const entries = Array.from(this.licenseCache.entries()).map(([licenseId, { cachedAt }]) => ({
      licenseId,
      cachedAt,
    }));
    return {
      size: this.licenseCache.size,
      entries,
    };
  }

  /**
   * Verify webhook signature using HMAC-SHA256
   * 
   * @param payload - Raw request body
   * @param signature - The signature to verify
   * @returns Whether the signature is valid
   */
  private verifySignature(payload: string, signature: string): boolean {
    const expectedSignature = this.computeSignature(payload);
    
    // Use timing-safe comparison to prevent timing attacks
    return this.timingSafeEqual(expectedSignature, signature);
  }

  /**
   * Compute HMAC-SHA256 signature for a payload
   * 
   * @param payload - The payload to sign
   * @returns Hex-encoded signature
   */
  private computeSignature(payload: string): string {
    return crypto
      .createHmac('sha256', this.config.webhookSecret)
      .update(payload)
      .digest('hex');
  }

  /**
   * Timing-safe string comparison to prevent timing attacks
   * 
   * @param a - First string
   * @param b - Second string
   * @returns Whether strings are equal
   */
  private timingSafeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) {
      return false;
    }
    
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    
    return crypto.timingSafeEqual(bufA, bufB);
  }

  /**
   * Parse a webhook event from JSON payload
