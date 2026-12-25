# CoBuddy Customer Backend — Enterprise NestJS & PostgreSQL Service

[![NestJS Version](https://img.shields.io/badge/NestJS-11.0.0-E0234E?style=flat-square&logo=nestjs)](https://nestjs.com/)
[![Prisma ORM](https://img.shields.io/badge/Prisma-7.9.1-2D3748?style=flat-square&logo=prisma)](https://www.prisma.io/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-7-DC382D?style=flat-square&logo=redis)](https://redis.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-Proprietary-blue.svg?style=flat-square)](LICENSE)

The **Customer Backend** is the core server application powering the **CoBuddy Customer Mobile Application**. Built with NestJS, Prisma ORM, PostgreSQL, and Socket.IO, this service manages client authentication, companion discovery, end-to-end booking state machines, Razorpay payment capture, real-time messaging, emergency SOS dispatch, and Server-to-Server (S2S) synchronization with the CoBuddy Admin Platform and Companion Backend.


### Current Android beta releases (Dec 25, 2026)

[Customer v1.0.79](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.79) · [Customer ARM64 APK](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/download/v1.0.79/CoBuddy-Customer_v1.0.79-arm64-v8a.apk) · [Companion v1.0.141](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.141) · [Companion ARM64 APK](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/download/v1.0.141/CoBuddy-Companion_v1.0.141-arm64-v8a.apk)

**Backend deployments:** [Customer c79e6b1](https://github.com/CoBuddyHQ/CobuddyCustomerBackend/actions/runs/51832626131) (live KYC review evidence + private media proxy + BYTEA backup + masked doc persistence + resubmission + customer-side 30m overlap guard), [Companion 6875bab](https://github.com/CoBuddyHQ/CoBuddyCompanionBackend/actions/runs/51832634071) (live review evidence + private media proxy + fresh live GPS distance fallback + `PUT /scheduled` opt-in + offline scheduled discovery + 24h/1h/15m reminder cron + quiet active-session alerts) and [Admin 2cb28b1](https://github.com/CoBuddyHQ/CoBuddy-Admin/actions/runs/51758894854) succeeded.

**QA status (Dec 26, 2026):** Customer signed release [51830597392](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/actions/runs/51830597392) (`8cb4711`, two-tab Book Now / Schedule Later switcher, 3/5/10 km radius pills, expand & scheduled CTAs, rounded distance privacy note, includes `v1.0.78` booking rules) and Companion signed release [51832648912](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/actions/runs/51832648912) (`86a90ff`, independent Schedule Later opt-in toggle + consented foreground live GPS heartbeat, includes `v1.0.140` Book Now / Scheduled rules copy) succeeded. Companion [PR #39](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/pull/39) is included in signed release [51780568372](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/actions/runs/51780568372); main TypeScript and 249/249 unit tests passed. Test-only [PR #40](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/pull/40) passed 251/251 tests, including the rendered category screen with mocked save/reload and retry. [Fresh API 35 x86_64 emulator smoke](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/actions/runs/51783592729) verified checksum, installation and launch without immediate app crash. Physical ARM64 phone, actual account login/category save/relogin and end-to-end KYC/payment remain unverified.

---

## Table of Contents

- [1. System Architecture & Cross-Service Topology](#1-system-architecture--cross-service-topology)
- [2. Core Features & Business Domains](#2-core-features--business-domains)
- [3. Deep Technical System Design](#3-deep-technical-system-design)
  - [3.1 Booking & Payment State Machine](#31-booking--payment-state-machine)
  - [3.2 KYC Verification & S2S Admin Sync](#32-kyc-verification--s2s-admin-sync)
  - [3.3 Real-Time WebSocket Architecture](#33-real-time-websocket-architecture)
  - [3.4 Security & Token Rotation](#34-security--token-rotation)
- [4. Directory & Module Structure](#4-directory--module-structure)
- [5. Complete API Reference](#5-complete-api-reference)
- [6. Database Schema & Prisma Models](#6-database-schema--prisma-models)
- [7. Environment Configuration](#7-environment-configuration)
- [8. Local Development & Docker Setup](#8-local-development--docker-setup)
- [9. Testing & Code Quality](#9-testing--code-quality)

---

## 1. System Architecture & Cross-Service Topology

The CoBuddy platform operates on a tri-service distributed architecture where each business persona has a dedicated backend and database, interconnected via authenticated Server-to-Server (S2S) HTTP APIs and event bridges:

```mermaid
flowchart TD
    subgraph Clients["Client Layer"]
        CA["Customer Mobile App<br/>(React Native / Android / iOS)"]
    end

    subgraph CustomerService["Customer Backend (Port 4002 / 4402)"]
        GW["NestJS API Gateway & HTTP Middleware"]
        AuthM["Auth & Token Rotation"]
        BookM["Booking & Session Orchestrator"]
        KycM["KYC Document Service"]
        ChatGW["Socket.IO Chat Gateway"]
        PayM["Razorpay Payment Service"]
        SafeM["Safety & SOS Dispatcher"]
        PrismaC["Prisma ORM 7.x"]
    end

    subgraph Storage["Customer Data Layer"]
        CDB[("PostgreSQL 16<br/>cobuddy_customer")]
        CRedis[("Redis 7<br/>Cache & Rate Limiting")]
    end

    subgraph CompanionService["Companion Backend (Port 4001 / 4401)"]
        CompAPI["Companion S2S Endpoints"]
    end

    subgraph AdminService["Admin Operations (Port 4000 / 4400)"]
        AdminAPI["Admin Verification & Internal Sync"]
        AdminWeb["Admin Frontend Dashboard (Port 43100)"]
    end

    CA -->|REST API / HTTPS| GW
    CA -->|WebSockets / WSS| ChatGW

    GW --> AuthM
    GW --> BookM
    GW --> KycM
    GW --> PayM
    GW --> SafeM

    AuthM & BookM & KycM & PayM & SafeM --> PrismaC
    PrismaC --> CDB
    GW --> CRedis

    BookM -->|S2S Dispatch / X-Internal-Service-Key| CompAPI
    KycM -->|S2S KYC Evidence Sync| AdminAPI
    AdminAPI -->|S2S Approval Callback /internal/verification-status| KycM
    SafeM -->|S2S Real-Time SOS Alert| AdminAPI
```

---

## 2. Core Features & Business Domains

* **Authentication & Identity**: Passwordless phone number OTP login, allowlisted test numbers for QA, cryptographically salted JWT access tokens (15m expiry) and hashed refresh tokens stored in database with instant revocation.
* **Onboarding & Profiling**: Multi-step onboarding workflow (Legal Consent $\rightarrow$ Location Permissions $\rightarrow$ Notification Permissions $\rightarrow$ Basic Profile Setup $\rightarrow$ Safety Tutorial).
* **Companion Discovery**: Geo-spatial discovery with latitude/longitude bounding, city/area filtering, interest tag matching, hourly price sorting, and dynamic campaign banners.
* **Booking Lifecycle Orchestrator**: Atomic booking requests with duration, venue selection, counter-offers, companion S2S sync, and automated timeouts.
* **Payment & Escrow**: Razorpay order initialization, webhook signature verification (`X-Razorpay-Signature`), captive in-app wallet balance, and platform service fee calculations.
* **KYC & Trust Safety**: Multi-part document upload (Aadhaar, PAN, DL, Voter ID, Passport), selfie validation, automated S2S synchronization to Admin Verification Queue, and internal approval webhooks.
* **Real-time Chat**: Private 1-on-1 WebSocket chat rooms between customers and companions with read receipts, typing indicators, and message history persistence.
* **Safety & Emergency SOS**: Panic button dispatcher saving location coordinates, triggering internal emergency logs, and notifying Admin Safety Operations.

---

## 3. Deep Technical System Design

### 3.1 Booking & Payment State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING_COMPANION_ACCEPTANCE: Customer creates booking
    PENDING_COMPANION_ACCEPTANCE --> ACCEPTED: Companion accepts
    PENDING_COMPANION_ACCEPTANCE --> DECLINED: Companion declines
    PENDING_COMPANION_ACCEPTANCE --> EXPIRED: 15-minute response timeout

    ACCEPTED --> PAYMENT_PENDING: S2S sync confirms acceptance
    PAYMENT_PENDING --> CONFIRMED: Razorpay captured / Wallet deducted
    PAYMENT_PENDING --> CANCELLED: Payment window expires

    CONFIRMED --> IN_PROGRESS: Both parties check-in via OTP
    IN_PROGRESS --> COMPLETED: Companion confirms & Customer signs off
    IN_PROGRESS --> DISPUTED: Customer or Companion raises incident

    COMPLETED --> REVIEWED: Customer submits review & rating
    REVIEWED --> [*]
    DECLINED --> [*]
    CANCELLED --> [*]
```

### 3.2 KYC Verification & S2S Admin Sync

1. **Client Submission**: Customer uploads front/back ID images and selfie through `/api/v1/kyc/document` and `/api/v1/kyc/selfie`.
2. **Local Persistence**: Evidence files are stored in `./uploads/kyc/` with randomized UUID filenames, and recorded in `customer_kyc` table (`status: pending`).
3. **Admin Queue Sync**: Customer backend triggers an internal S2S POST request to `Admin Backend:4000/api/internal/verification/cases/sync` with applicant metadata and document URLs.
4. **Admin Review**: Compliance operators review documents in the Admin Portal (`/verification`).
5. **S2S Callback**: Upon clicking *Approve* or *Reject*, Admin Backend notifies Customer Backend at `POST /api/v1/internal/verification-status`.
6. **State Finalization**: Customer Backend atomically updates `Customer.kycStatus = 'verified'` and records timestamp in `CustomerKyc.verifiedAt`.

### 3.3 Real-Time WebSocket Architecture

The chat gateway runs on NestJS `@WebSocketGateway({ namespace: '/chat' })`:
* **Handshake Authentication**: Clients authenticate by passing `Authorization: Bearer <token>` in connection headers.
* **Room Isolation**: Sockets join rooms partitioned by `conversationId`. Direct cross-customer or eavesdropping is prevented by authorization interceptors verifying booking ownership.
* **Events Emitted**:
  * `sendMessage`: Dispatches outbound message payload.
  * `newMessage`: Broadcasts message to the counter-party room.
  * `messageDelivered` & `messageRead`: Updates delivery receipts.
  * `typing`: Ephemeral indicator for real-time typing state.

### 3.4 Security & Token Rotation

* **Strict Content-Type Separation**: APIs reject unauthorized media types using Multer magic-byte inspection (`validateUpload`).
* **S2S Guarding**: All `/api/v1/internal/*` routes are strictly gated by `InternalServiceGuard`, which validates incoming requests against `INTERNAL_SERVICE_SECRET`.
* **PII Redaction**: Document numbers in logs and status responses are automatically masked to last 4 digits (e.g., `****3771`).

---

## 4. Directory & Module Structure

```text
cobuddy-customer-backend/
├── prisma/
│   ├── schema.prisma              # Database schema definitions & enums
│   └── seed.ts                    # Development database seeds
├── src/
│   ├── common/
│   │   ├── decorators/            # @CurrentCustomer(), @Public()
│   │   ├── filters/               # Global HttpExceptionFilter
│   │   ├── guards/                # JwtAuthGuard, InternalServiceGuard
│   │   ├── interceptors/          # Logging & Audit interceptors
│   │   └── utils/                 # File validation & encryption helpers
│   ├── config/
│   │   └── env.config.ts          # Zod-validated environment schema
│   ├── modules/
│   │   ├── account/               # Profile, location, languages
│   │   ├── auth/                  # Phone OTP, JWT, token rotation
│   │   ├── booking/               # Booking orchestrator & internal sync
│   │   ├── chat/                  # Socket.IO gateway & message history
│   │   ├── companion-client/      # S2S client communicating with Companion backend
│   │   ├── discovery/             # Companion feeds, filters, campaigns
│   │   ├── kyc/                   # Documents, selfies, admin S2S bridge
│   │   ├── payment/               # Razorpay order generation & capture
│   │   ├── reviews/               # Session ratings & reviews
│   │   ├── safety/                # Trusted contacts & SOS dispatcher
│   │   ├── session/               # Check-in OTPs & session completion
│   │   ├── support/               # Support tickets & internal escalation
│   │   ├── system/                # Master data & system health
│   │   ├── uploads/               # Secure static file serving
│   │   └── wallet/                # Customer wallet ledger & top-ups
│   ├── prisma/                    # PrismaService abstraction
│   ├── app.module.ts              # Root NestJS application module
│   └── main.ts                    # NestJS bootstrapping & Swagger setup
├── uploads/                       # Secure local storage for KYC & avatars
├── test/                          # End-to-end integration test suites
├── Dockerfile                     # Multi-stage production container build
├── package.json                   # Dependencies & build scripts
└── tsconfig.json                  # TypeScript compiler options
```

---

## 5. Complete API Reference

All routes are prefixed with `/api/v1`.

### 5.1 Authentication (`/auth`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/request-otp` | Public | Sends 6-digit OTP to mobile number |
| `POST` | `/auth/verify-otp` | Public | Validates OTP and returns JWT tokens |
| `POST` | `/auth/refresh` | Public | Exchanges refresh token for new access token |
| `POST` | `/auth/logout` | Authenticated | Revokes current session refresh token |

### 5.2 KYC Verification (`/kyc`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/kyc/status` | Authenticated | Retrieves current KYC verification state |
| `POST` | `/kyc/document` | Authenticated | Uploads front & back ID image evidence |
| `POST` | `/kyc/selfie` | Authenticated | Uploads portrait selfie image |
| `POST` | `/kyc/resubmit` | Authenticated | Resets rejected status for resubmission |
| `GET` | `/kyc/files/:folder/:file` | Authenticated | Authorized download of personal documents |

### 5.3 Discovery & Companions (`/discovery`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/discovery/companions` | Public / Auth | Search companions with filters (city, price, tags) |
| `GET` | `/discovery/companions/:id` | Public / Auth | Detailed companion profile & availability |
| `GET` | `/discovery/campaigns` | Public | Active promotional banners & announcements |
| `GET` | `/discovery/interests` | Public | Categorized interests and activities |

### 5.4 Bookings & Sessions (`/bookings`, `/sessions`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/bookings` | Authenticated | Creates a new booking request |
| `GET` | `/bookings` | Authenticated | Lists customer booking history |
| `GET` | `/bookings/:id` | Authenticated | Details and current timeline for a booking |
| `POST` | `/bookings/:id/cancel` | Authenticated | Cancels booking according to policy |
| `POST` | `/sessions/:id/check-in` | Authenticated | Verifies meeting check-in code |
| `POST` | `/sessions/:id/complete` | Authenticated | Confirms session conclusion |

### 5.5 Payments & Wallet (`/payments`, `/wallet`)
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/payments/create-order` | Authenticated | Generates Razorpay checkout order |
| `POST` | `/payments/verify` | Authenticated | Verifies Razorpay HMAC signature |
| `GET` | `/wallet/balance` | Authenticated | Fetches wallet balance & ledger records |

### 5.6 Internal S2S Endpoints (`/internal`)
*Protected by `X-Internal-Service-Key`.*
| Method | Endpoint | Source | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/internal/verification-status` | Admin | Syncs KYC approval/rejection decision |
| `POST` | `/internal/bookings/sync-status` | Companion | Receives companion booking acceptance/rejection |
| `POST` | `/internal/bookings/:id/status-update`| Companion | Syncs live meeting check-in & completion |
| `POST` | `/internal/bookings/customers/:id/ban`| Admin | Enforces customer ban across platform |

---

## 6. Database Schema & Prisma Models

The database contains 25 relational tables managed via Prisma migrations:

* **`Customer`**: Core customer account record (phone, name, bio, location, `kycStatus`, `accountStatus`).
* **`CustomerKyc`**: Document URLs, document numbers, verification statuses, timestamps.
* **`CustomerBooking`**: Booking lifecycle, schedule, duration, amounts, counter-offer snapshots.
* **`CustomerSession`**: In-person session tracking, check-in pins, completion timestamps.
* **`CustomerWallet` & `CustomerTransaction`**: Double-entry ledger for credits, deductions, and refunds.
* **`CustomerConversation` & `CustomerMessage`**: Message history and read receipts.
* **`CustomerSos`**: Panic triggers, GPS coordinates, dispatch records.
* **`CustomerReview`**: Ratings (1-5 stars) and feedback notes for companions.

---

## 7. Environment Configuration

Copy `.env.example` to `.env` and fill in credentials:

```env
# Application
NODE_ENV=development
PORT=4002
API_PREFIX=/api/v1

# Database & Cache
DATABASE_URL=postgresql://customer_audit:local-audit-placeholder-not-a-secret-20261018@localhost:45432/cobuddy_customer_audit?schema=public
REDIS_HOST=localhost
REDIS_PORT=46372

# Security & Tokens
JWT_ACCESS_SECRET=local-dev-jwt-access-secret-32-chars-minimum
JWT_REFRESH_SECRET=local-dev-jwt-refresh-secret-32-chars-minimum
JWT_ACCESS_EXPIRATION=15m
JWT_REFRESH_EXPIRATION=7d

# S2S Cross-Service Secrets
INTERNAL_SERVICE_SECRET=local-audit-placeholder-not-a-secret-20261018
ADMIN_API_URL=http://localhost:4400
COMPANION_API_URL=http://localhost:4401

# Payment Gateway (Razorpay)
RAZORPAY_KEY_ID=<your_razorpay_test_key_id>
RAZORPAY_KEY_SECRET=rzp_secret_placeholder
RAZORPAY_WEBHOOK_SECRET=webhook_secret_placeholder
```

---

## 8. Local Development & Docker Setup

### Prerequisites
* Node.js 20.x or 22.x
* PostgreSQL 16
* Redis 7
* Docker & Docker Compose (optional for containerized orchestration)

### Local Native Run
```bash
# 1. Install dependencies
npm install

# 2. Run Prisma migrations
npx prisma migrate dev

# 3. Start development server with live reload
npm run start:dev
```
The server will start on `http://localhost:4002`. Swagger OpenAPI docs will be available at `http://localhost:4002/api/docs`.

### Docker Compose Run
```bash
docker compose up -d cobuddy-audit-performance-customer-backend-1
```

---

## 9. Testing & Code Quality

The repository maintains 100% test passing rates with strict contract validation:

```bash
# Run unit and contract tests
npm test

# Run tests with coverage
npm run test:cov

# Run linter
npm run lint
```
* **Current Test Suite**: Latest PR `#11` merged & deployed to Azure (`be9fa03`). `npm run build` exits `0`, `tsc --noEmit` exits `0`, and `booking.service.spec.ts` + `payment.lifecycle.spec.ts` pass (`26 / 26` tests).

---

## 10. Current Azure Deployment & Recent Fixes (December 2026)

* **Azure App Service**: `https://cobuddy-customer-api-avinash-gshhhhfbdrf2dab4.indiasouthcentral-01.azurewebsites.net`
* **Internal S2S Payment Verification Endpoint**: Added `GET /api/v1/internal/bookings/:id/payment-status` (`InternalServiceGuard`, `X-Internal-Service-Key`) so Companion Backend can authoritatively reconcile booking payment state before session Check-In (unauthenticated requests return `401`).
* **Downstream Payment Sync Retry**: `PaymentService.confirmBookingPayment` now re-invokes `syncConfirmedBookingDownstream(bookingId)` even when a booking is already marked `completed`/`confirmed`, and logs warnings if downstream Companion sync fails or returns `false`.
* **Simulated Payments & QA OTP**: Simulated payment bypass (`ALLOW_SIMULATED_PAYMENTS`) is restricted to `NODE_ENV !== 'production'`. QA bypass OTP is currently active on `cobuddy-customer-api-avinash` (`POST /api/v1/auth/send-otp` returned `200`, `otpChannel: "bypass"`).

---

## 11. December 17, 2026 Update — DigiLocker, Upload Performance & FCM Push

* **Cashfree DigiLocker V2 KYC (`AADHAAR`, `PAN`, `DRIVING_LICENSE`)**: Added metadata-only verification flow plus additive SQL migration `20261217190000_kyc_digilocker_meta` (`ALTER TABLE "customer_kyc" ADD COLUMN IF NOT EXISTS "digilockerMeta" JSONB`). Raw Aadhaar numbers, OTPs, and photos are not stored in DB or logs.
* **Upload Validation & Streaming Fixes**:
  * Header validation now reads only the first 16 bytes (instead of full-file `readFileSync`), supports Android image-family mismatches and extensionless `content://` photos, and rejects spoofed headers/non-WebP `RIFF`.
  * `streamPublicFile` / `streamPrivateFile` avoid pulling `BYTEA` blobs when disk files exist, guard missing `createdAt` safely for `ETag` generation, and return `304 Not Modified` on `If-None-Match`.
  * Configured tunable `pg.Pool` (`DB_POOL_MAX`, default `25`, idle `30s`, connect `10s`).
* **Google FCM HTTP v1 Push Sender**: Added zero-dependency `FcmService` with cached OAuth2 tokens, `CustomerSetting` preference checks, high-priority Android channels (`cobuddy_bookings`, `cobuddy_chat`, `cobuddy_sessions`, `cobuddy_safety`, `cobuddy_payments`, `cobuddy_kyc`, `cobuddy_notifications`), and post-commit triggers across Booking, Chat, and Session services. Set `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` on Azure to enable live closed-app delivery.
* **Verification**: `npm run build` exit `0`, Jest **36/36 suites (212/212 tests) PASS**.

---

## 12. December 20, 2026 Update — Fail-Closed KYC Booking Gate & Awaited Admin Sync (`8ae524b`)

* **Mandatory KYC Gate Before Booking**: `BookingService.createBooking` now enforces fail-closed `customer.kycStatus === 'verified'` (returning `403 KYC_REQUIRED` for unverified or missing customer records).
* **Awaited Admin Verification Sync**: `KycService.submitSelfie`, `submitDocument`, and `resubmit` now `await` `syncToAdmin`, check `res.ok`, log warnings on failure, and return `adminSynced`.
* **Tightened Simulated Payment Guard**: `confirmBookingPayment` and both `verifyPayment` simulated-signature branches (booking + wallet top-up) strictly require `NODE_ENV !== 'production' && ALLOW_SIMULATED_PAYMENTS === 'true'`.
* **Verification**: `booking/` + `kyc/` Jest **7/7 suites (43/43 PASS)**, `payment/` Jest **2/2 suites (23/23 PASS)**; deployed to Azure (`50614869641`).
* **Paired Apps**: [KoBuddy Customer v1.0.42](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.42) · [KoBuddy Companion v1.0.92](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.92) · [Org README](https://github.com/CoBuddyHQ/.github).

---

## 13. December 21, 2026 Update — Validation Audit, Auth/KYC/Profile/Safety Guards & Counter FCM

* **Shared Field Validation (`src/common/utils/field-validation.util.ts`)**: Added strict boolean/trim transforms, E.164 normalization, 7-country code extraction, strict `DD/MM/YYYY` parsing & exact age check, and leading-zero-preserving KYC document format validation (Aadhaar/VID/PAN/DL/Passport/Voter ID) with unit specs (`field-validation.spec.ts`).
* **Auth, KYC, Profile, Safety & Booking Fixes**: Added typed DTOs on `resend-otp`/`logout` and 6-digit OTP regex; strict consent booleans, `DL` alias, `mkdirSync` + orphan cleanup, `image/webp`/`.jfif` alignment, and verified-downgrade `ConflictException` guard in KYC; KYC demographic lock, DOB-vs-age check, explicit consent flag guard, and `emptyToNull` clearable fields in Profile; 3-contact cap/self-phone/duplicate checks in Safety; and `'counter_proposed'` FCM notification trigger in Booking.
* **Verification**: `tsc --noEmit` exit `0`, Jest **37/37 suites (227/227 tests) PASS**. Pushing to `main` triggers [main_cobuddy-customer-api-avinash.yml](.github/workflows/main_cobuddy-customer-api-avinash.yml).
* **Dec 21 Sync Note**: Customer Azure API deployed (`50673502550`); paired Companion app updated to forward MSG91 `invisibleVerified` tokens for server-side verification.

---

## 14. December 21, 2026 (Batch 2) — Scoped Razorpay CSP, Refund Guard & Companion Media Origin

* **Razorpay Hosted Checkout CSP (`src/main.ts`)**: Scoped relaxed `Content-Security-Policy` strictly to `/api/v1/payments/checkout` so `https://checkout.razorpay.com` executes cleanly in the system browser without weakening global API CSP.
* **Production Refund Guard (`booking.service.ts`)**: Added `NODE_ENV !== 'production'` check on `ALLOW_SIMULATED_REFUNDS` in both customer- and companion-initiated cancellation handlers.
* **Companion Media Origin Normalization (`companion-client.service.ts`)**: Resolved relative `/uploads/public/...` and localhost URLs on `photoUrl`/`photos`/`galleryPhotos` against `COMPANION_API_URL` instead of Customer Backend origin.
* **Verification**: `tsc --noEmit` exit `0`; `payment/` + `booking/` Jest **6/6 suites (54/54 PASS)**. Azure deploy: `50679541015` (**success**). Published apps: [Customer v1.0.44](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.44) · [Companion v1.0.99](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.99) (run `50729446166` **success**).


---

## 15. December 21, 2026 (Batch 3) — Call Signaling Guards, `read_only` Block & Expiry

* **Completed-Booking Call Block & Cleanup (`chat.service.ts`)**: Blocked call initiation on `read_only` (completed) conversations alongside `closed`; moved pending-call cleanup after authorization checks; cleared pending calls on `call_missed`, `call_cancel`, and `call_expired`; and attached `expiresAt` (`+45s`) to inbound `call_initiate` signals.
* **Verification**: `tsc --noEmit` exit `0`; `chat/` Jest **2/2 suites (4/4 tests) PASS**. Azure deploy: `50742969401` (**success**). Published APKs: [Customer v1.0.49](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.49) (run `50742995620` **success**, ARM64 `44.71 MB` / x86_64 `49.22 MB` / Universal `130.81 MB`) · [Companion v1.0.103](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.103) (run `50743017463` **success**, ARM64 `47.32 MB` / x86_64 `51.67 MB` / Universal `135.24 MB`).
* **External Infra Pending**: `TURN_URLS`/`TURN_USERNAME`/`TURN_CREDENTIAL` (cellular NAT traversal) and `FIREBASE_*` + `google-services.json` (killed-app FCM call wake-up).

---

## 16. December 21, 2026 (Batch 4) — Session Revocation, Chat Receipts/Edit/Unsend, Video Call Signals & Perf

* **Schema & Startup Safety (`prisma/migrations/20261221123000_sessions_chat_receipts_indexes`, `prisma.service.ts`)**: Additive idempotent columns/indexes (`tokenVersion`, `sid`, `revokedAt`, `lastActiveAt`, delivery/read/edit/unsend fields, and composite hot indexes) applied safely via `IF NOT EXISTS` in `PrismaService.ensureAdditiveColumns()`.
* **Multi-Device Session Logout (`auth.service.ts`, `jwt.strategy.ts`, `account.service.ts`, `redis.service.ts`, `chat.gateway.ts`)**: Bound JWTs to `sid`+`tv`, Redis-backed `sid`/`tokenVersion` revocation + `session_revoked` pub/sub broadcast, fixed `isCurrent`/`revokeSession('others')` to use `currentSid`, and disconnected revoked sockets immediately on logout/deactivate/delete/ban.
* **Chat Receipts, Edit, Unsend & Video Signals (`chat.service.ts`, `chat.controller.ts`, `internal-chat.controller.ts`)**: Populated companion/customer avatars, added delivered/read timestamps + `mark_delivered`/`mark_read` WS events, 15m `editMessage`, `deleteMessage` (unsend, preserves flagged moderation text), S2S chat event relays, and `callType: 'audio' | 'video'` + video upgrade signals.
* **Performance & Caching (`companion-client.service.ts`, `discovery.service.ts`, `uploads.service.ts`)**: Removed global O(N²) `presence_change` broadcast, activated 60s `campaignsCache` & `masterBundleTtlMs`, added in-flight promise dedup + bounded LRU (`200`), parallelized discovery queries, added review-sync cron overlap guard, `365d immutable` static cache headers, and fast `HEAD` uploads.
* **Verification**: `tsc --noEmit` exit `0`; full Jest **37/37 suites (227/227 tests) PASS**. Azure deploy: `50751176518` (**success**, `b236ad6`, `/health/ready` `200` DB+Redis connected). Published APKs: [Customer v1.0.50](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.50) (run `50750774625` **success**, ARM64 `44.74 MB` / x86_64 `49.25 MB` / Universal `130.84 MB`) · [Companion v1.0.104](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.104) (run `50750786933` **success**, ARM64 `47.36 MB` / x86_64 `51.71 MB` / Universal `135.29 MB`).

---

## 17. December 21, 2026 (Batch 4.1) — Video Call Signaling Removed (Voice-Only)

* **Audio-Only Signaling (`chat.controller.ts`, `chat.service.ts`)**: Removed `call_video_toggle`, `call_upgrade_request`, `call_upgrade_accept`, `call_upgrade_decline`, and `callType`.
* **Deploy & APKs**: Azure deploy `50755133894` (**success**, `f1549b3`, `/health/ready` `200`). Published: [Customer v1.0.51](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.51) (run `50755154072`, ARM64 `44.73 MB` / x86_64 `49.23 MB` / Universal `130.83 MB`) · [Companion v1.0.105](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.105) (run `50755164094`, ARM64 `47.35 MB` / x86_64 `51.70 MB` / Universal `135.27 MB`).

---

## 18. December 24, 2026 (Batch 5) — Razorpay Test Mode Hardening & Audit Fixes

* **Deployed**: Commits `7e7639e` + `d91bac6` (`axios@1.23.0`, `mysql2@3.27.0` audit overrides), Azure deploy `51620590339` (**success**). Published APKs: [Customer v1.0.52](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.52) (run `51619659265`, ARM64 `44.72 MB` / x86_64 `49.23 MB` / Universal `130.83 MB`) · [Companion v1.0.106](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.106) (run `51619672184`, ARM64 `47.36 MB` / x86_64 `51.70 MB` / Universal `135.28 MB`).
* **Schema Isolation (`prisma/migrations/20261224195500_razorpay_test_mode_isolation`, `prisma.service.ts`)**: Additive `IF NOT EXISTS` columns (`CustomerBooking.paymentMode`, `CustomerTransaction.isTestMode`, `CustomerRazorpayOrder.{isTestMode,paymentMethod,failureReason,refundId}`) and indexes keeping test transactions isolated from live balances/payouts.
* **Bypass Removal & Checkout Polish (`payment.service.ts`, `payment.dto.ts`, `system.controller.ts`)**: Direct bypasses disabled (`403 Forbidden`), strict 64-char hex HMAC + Razorpay Capture API verification, UTF-8 + responsive `<meta charset="utf-8">` hosted checkout HTML with `TEST MODE – NO REAL CHARGE`, **UPI / Card / Net Banking** options, QR demo notice, signed `mark-failed` endpoint, and idempotent Companion/Admin sync.
* **Verification**: Payment Jest **2/2 suites (26/26 tests) PASS**, CI build + `npm audit --omit=dev --audit-level=high` **PASS**.

---

## 19. December 25, 2026 (Batch 6 Deployed) — Live Maps, Credits/Refunds, Liveness & Session Extension Sync

* **Deployed**: Merge `65905e5`, Azure deploy `51645392901` (**success**, `/health` HTTP `200`). Published APKs: [Customer v1.0.53](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.53) (run `51645620786`, ARM64 `45.29 MB` / x86_64 `49.80 MB` / Universal `131.40 MB`) · [Companion v1.0.107](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.107) (run `51645487797`, ARM64 `47.42 MB` / x86_64 `51.76 MB` / Universal `135.34 MB`).

### Google Maps Demo Proxy, Quota Guard & Booking-Scoped Live Location

* **Maps Proxy (`src/modules/maps/`)**: Authenticated server-side proxy for **Places API (New)**, **Geocoding API v4** (not legacy v3), and **Routes API v2** (`computeRoutes` + polyline decoder). Enforces `GOOGLE_MAPS_MODE` (blocks demo credentials in production), daily quota cap (`GOOGLE_MAPS_DEMO_DAILY_LIMIT=80`, HTTP `429 quotaExhausted` hard-stop), TTL caching (`places` 10m, `geocode` 24h, `routes` 5m), and zero coordinate logging.
* **Booking-Scoped Socket.IO (`chat.gateway.ts`, `internal-chat.controller.ts`, `booking.service.ts`)**: Added `join_booking_location` / `leave_booking_location` (verifies booking membership + active status), S2S `POST /api/v1/internal/chat/location-relay`, and `notifyAdminLocationStop` on `cancelBooking()`.
* **Verification**: Jest **3/3 suites (9/9 tests) PASS**, `nest build` **exit 0**, live `MapsService` demo smoke **PASS** (`Places=1`, `Geocode v4=Delhi`, `Routes v2=4.7 km / 13 min / 77 pts`, `cached=true`, zero billing). Released to `main` (Batch 6).


---

## 20. December 25, 2026 (Batch 7 Deployed) — Cashfree Face Liveness/Match & Booking KYC Notification

* **Deployed**: Commit `ceb1673`, Azure deploy `51656971307` (**success**, `/health` HTTP `200`). Published APKs: [Customer v1.0.54](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.54) (run `51656994577`, ARM64 `56.39 MB` / x86_64 `61.82 MB` / Universal `162.29 MB`) · [Companion v1.0.115](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.115) (run `51660167360`, ARM64 `58.00 MB` / x86_64 `63.27 MB` / Universal `165.64 MB`).
* **Cashfree Face Liveness & Match (`cashfree-digilocker.service.ts`, `liveness-session.service.ts`, `kyc.service.ts`)**: Wired `POST /face-liveness` and `POST /face-match` behind existing `CASHFREE_SECURE_ID_*` credentials when `FACE_MATCH_SERVICE_URL` is unset. Rejects `MULTIPLE_FACES_DETECTED`, `FACE_NOT_DETECTED`, and `REAL_FACE_NOT_DETECTED` spoofs (`retake_required`); keeps `sandbox.cashfree.com` strictly `manual_review_required` (`sandboxResultOnly: true`, never approves live KYC); calculates 18+ age strictly from verified DOB; reads uploaded selfies with `basename()` + UUID validation (zero raw image/token logging).
* **Booking KYC Notification (`booking.service.ts`)**: Deduplicated (10-min) `customerNotification` (`category: 'kyc'`, deep link to `KYCStack`) + FCM push when `createBooking()` rejects with `403 KYC_REQUIRED`.

---

## 21. December 24, 2026 (Released) — Booking-Only CoBuddy Credits & Explicit Refund Methods

* **Schema & Additive Migration (`prisma/schema.prisma`, `prisma/migrations/20261224221500_customer_credits_and_refund_methods`, `prisma.service.ts`)**: Added `CustomerWallet.{paidCredits, promoCredits, testCredits}`, `CustomerTransaction.creditBucket`, and `CustomerBooking.{creditPaidAmount, creditPaidBucket, refundMethod, refundStatus, refundAmount, refundId, refundConsentAt}` with `IF NOT EXISTS` guards.
* **Server-Side Withdrawal Disablement (`wallet.service.ts`, `wallet.controller.ts`, `system.controller.ts`)**: Customer `withdrawMoney`, `addBankAccount`, and `addPaymentMethod('bank_account')` unconditionally throw `403 Forbidden` in every environment (even when simulated payments are enabled); `getWithdrawalMethods()` returns `[]`. Added atomic `POST /api/v1/wallet/pay-booking` with strict `test`/`live` bucket isolation, `accepted`-status check, and downstream Companion/Admin payment sync (`[TEST_MODE_NO_REAL_CHARGE]` marker for test credits).
* **Refund Quote & Cancellation Flow (`booking.controller.ts`, `booking.service.ts`, `booking.dto.ts`)**: Added `GET /api/v1/bookings/:id/refund-quote` and upgraded `PATCH /api/v1/bookings/:id/cancel` with duplicate-refund guard, **Original Payment Method** default (Razorpay Refund API, stays `processing` until webhook unless API returns `processed`), optional **Instant CoBuddy Credits** (explicit `refundCreditConsent: true` required; production live blocked without `ALLOW_LIVE_CREDIT_REFUNDS='true'`; non-prod isolated in `testCredits`), and exact-bucket refund return for credit-paid bookings.
* **Top-Up & Refund Webhooks (`payment.service.ts`)**: Separated top-up credits into `testCredits` vs `paidCredits` (live top-ups gated by `ALLOW_LIVE_CREDIT_REFUNDS='true'`). Added idempotent `refund.processed` and `refund.failed` handlers (never reverts `completed` to `failed`, decrements `pendingRefunds` once).
* **Verification**: `prisma generate` exit `0`; wallet Jest **1/1 suite (15/15 tests) PASS** (+ booking/payment **7/7 suites, 68/68** = **8/8 suites, 83/83 tests**); `nest build` exit `0`. Released to `main` (Batch 6); Companion Earnings withdrawal untouched.


---

## 21. December 24, 2026 (Released) — Refund Pending/Retry, Razorpay Tip Orders & Chat Auto-Filter

* **Refund Pending & Idempotent Retry (`booking.service.ts`, `booking.controller.ts`)**: When Razorpay refund API fails or is unconfigured on `original_payment` cancellation, booking is now cancelled honestly (`status: 'cancelled'`, `paymentStatus: 'completed'`, `refundStatus: 'pending_retry'`, `refundId: null`, pending txn + `pendingRefunds` increment) instead of staying active. Added `POST /api/v1/bookings/:id/retry-refund` with atomic claim guard to retry safely without duplicate refunds.
* **Verified Razorpay Tip Payments (`payment.service.ts`, `payment.controller.ts`)**: Added `POST /api/v1/payments/tip/create-order` and `POST /api/v1/payments/tip/verify` (isolated via `TIP:<sessionId>` prefix — cannot be verified as a booking or wallet order), incrementing `CustomerSession.tipAmount`, recording `type: 'tip'` txn, and syncing `companionClient.creditTip()`.
* **Automatic Chat Safety Filter (`src/modules/chat/chat-filter.util.ts`, `chat.service.ts`)**: Masks Indian phone numbers, emails, and `wa.me`/`t.me` handles; blocks `upi://pay`, shortened phishing URLs, and violent/extortion threat phrases with `400 BadRequestException` (logs non-PII reason codes only).
* **Verification**: Jest **12/12 suites (96/96 tests) PASS** (`booking`, `payment`, `wallet`, `chat`); `nest build` exit `0`. Released to `main` (Batch 6).


---

## 22. December 24, 2026 (Released) — Server-Bound Active Liveness Nonce, Consent & Verified-ID Age Check

* **Liveness Sessions (`src/modules/kyc/liveness-session.service.ts`, `kyc.controller.ts`, `kyc.service.ts`, `dto/kyc.dto.ts`)**: Added `POST /api/v1/kyc/liveness/session` (requires `consentAccepted: true`, CSPRNG single-use nonce, 5-min expiry, randomized 5-step sequence starting with `look_straight` and ending with `hold_center`) and `POST /api/v1/kyc/liveness/verify` (atomic single-use nonce consumption, cross-user/replay/expiry rejection, ignores client pass flags, calls `FACE_MATCH_SERVICE_URL` when configured, separates sandbox results, computes 18+ eligibility strictly from verified ID DOB).
* **Verification**: Jest **4/4 KYC suites (17/17 tests) PASS**; `nest build` exit `0`; secret scan **0 hits**. Released to `main` (Batch 6).

### Authoritative Session Extension Lifecycle & Cross-App Timer Sync

- **Root Cause Fixed (Released Dec 25, 2026)**: Removed direct unverified `extendSession` bypasses and immediate local timer increments on both mobile apps. Fixed Customer `sessionClock.ts` double-counting `extensionMinutes` when `endsAt` is present.
- **Approval + Payment-Gated Flow**: Customer requests quote (`POST /sessions/:id/extensions/quote`) → creates `PENDING` extension (`POST /sessions/:id/extensions`, timer unchanged) → Companion receives real-time `session:extension_requested` modal/notification with **Accept / Decline** + expiry countdown → Customer pays via verified **Razorpay Checkout** (`EXT:<extId>`) or isolated **CoBuddy Credits** bucket → Only upon verified settlement does one authoritative server `endsAt` timestamp update and broadcast (`session:updated` + `serverTime`) to Customer, Companion, and Admin (`EXTENDED` with updated `endTime`, `durationMins`, and amounts).
- **Clock-Skew Sync & Recovery**: Both apps compute remaining time from `endsAt` + `serverTime` offset, recover open requests on `AppState` resume/reconnect/polling, and auto-expire open requests when a session ends or cancels.


---

## 23. December 25, 2026 (Batches 8–12) — Presence Sync, Concurrency Hardening & v1.0.57 / v1.0.119

* **Releases**: [Customer v1.0.57](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.57) (`bbdc1be`, run `51734181268` **success**, ARM64 `56.39 MB` / x86_64 `61.82 MB` / Universal `162.29 MB`) · [Companion v1.0.119](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.119) (`c31a327`, run `51734191096` **success**, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.65 MB`).
* **Azure Deploys**: Customer BE `4fa559b` (`51734873387`, **success**), Companion BE `82d574f` (`51736797018`, **success**), Admin `8ef4522` (`51734161851` deploy + `51734161808` Verify **success**).
* **Changes**: Preserved safe `503` config diagnostics (`HttpExceptionFilter`), filtered offline/stale companions in `DiscoveryService`, added `POST /api/v1/internal/companions/presence` cache invalidation, added per-booking `createOrder` mutex, `pg_advisory_xact_lock` + atomic booking claim before wallet credit debit, pre-claim `refundStatus: 'processing'` lock before Razorpay refund API, delayed-capture `[REFUND REQUIRED]` tagging, and fail-closed production JWT secret checks.


---

## 24. December 25, 2026 (Batches 13–14) — 4-Tier Front-Camera Fallback, Cancel CAS, Durable Refund Cron & v1.0.58 / v1.0.120

* **Releases**: [Customer v1.0.58](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.58) (`f644f1b`, run `51738982281` **success**, ARM64 `56.41 MB` / x86_64 `61.83 MB` / Universal `162.31 MB`) · [Companion v1.0.120](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.120) (`a3c087a`, run `51738993969` **success**, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.65 MB`).
* **Customer BE Changes**: Atomic `updateMany` CAS guard on no-refund cancellation (`5d6648a`, run `51738889448` **success**); durable `@Cron('*/5 * * * *') reconcilePendingRefunds()` checking provider refund lists before retry + surfacing `[REFUND REQUIRED]` delayed captures (Batch 14).


---

## 25. December 25, 2026 (Batch 15) — Cross-Repo Sync (v1.0.59 / v1.0.121)

* **Paired Releases**: [Customer v1.0.59](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.59) (`f2a940d`, run `51742599237` **success**, ARM64 `56.41 MB` / x86_64 `61.83 MB` / Universal `162.31 MB`) · [Companion v1.0.121](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.121) (`9f09a63`, run `51742608401` **success**, CI `51742608429` **success**, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.65 MB`).
* **Backend Sync**: Companion BE `47ad05f` (keyed HMAC-SHA256 bank binding + CAS + payout mismatch guard); Admin `49d767e` (Companion presence persistence migration + ordered idempotent sync, `Verify` `51743100860` **success**).

---

## 26. December 25, 2026 (Batch 16) — Profile Change Review Workflow & v1.0.64 / v1.0.124

* **Deployed**: `06b4e57` (run `51755403750` **success**, live `/health` `200`, `GET /api/v1/profile/change-requests` & `POST /api/v1/internal/profile-change-requests/test/decision` verified `401`). Added `CustomerProfileChangeRequest` (`profile_change_requests`), `POST/GET /profile/change-requests`, `POST /internal/profile-change-requests/:id/decision`, and `@Query('stageOnly')` on `POST /profile/photo`.
* **Paired Releases**: [Customer v1.0.64](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.64) (`51755430993`, ARM64 `56.43 MB` / x86_64 `61.85 MB` / Universal `162.33 MB`) · [Companion v1.0.124](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.124) (`51755439835`, ARM64 `58.02 MB` / x86_64 `63.29 MB` / Universal `165.66 MB`).

---

## 27. December 25, 2026 (Batch 17) — Fail-Closed Refunds & v1.0.65 / v1.0.125

* **Updated (`25ccdde`, deploy `51763223294`)**: Removed silent `original_payment` → simulated `CoBuddy Credits` fallback in `BookingService.cancelBooking()` so unconfigured/failed provider refunds always stay honestly `pending_retry`. Local `azure-config` template flipped to `ALLOW_SIMULATED_PAYMENTS=false`.
* **Tests**: `44/44` suites (`284/284` tests) **PASS**, `nest build=0`.
* **Paired Releases**: [Customer v1.0.65](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.65) (`51760605682`, ARM64 `56.59 MB` / x86_64 `62.01 MB` / Universal `162.49 MB`) · [Companion v1.0.125](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.125) (`51760615699`, ARM64 `58.03 MB` / x86_64 `63.29 MB` / Universal `165.66 MB`).

---

## 28. December 25, 2026 (Batch 18) — Hardened Isolated QA Guards & Live Razorpay Test Checkout PASS

* **Deployed (`7e464f7`, run `51766186945` success)**: Hardened `qa-fixture.util.ts` (`QA_ENVIRONMENT=isolated_qa`, shared Azure dev denied, distinct `QA_ISOLATED_DATABASE_URL`, `>=16`-char `QA_FIXTURE_HEADER_SECRET`, `QA_ALLOWED_USER_IDS` with zero fallback to `OTP_TEST_ALLOWED_PHONES`, zero live KYC/ledger writes). Live `/health` `200`, `/api/v1/qa/status` `401`.
* **Live Razorpay Test Proof**: ₹1,329 order `order_UGEzdd45w706fo` (`paid`, `pay_UGF0GlnBCrbvtJ`, `captured=True`, zero real charge) + extension `order_UGFDgEHIWj4ZCg` live Test Checkout.
* **Paired Releases**: [Customer v1.0.67](https://github.com/CoBuddyHQ/CobuddyCustomerIntegration/releases/tag/v1.0.67) (ARM64 `56.59 MB` / x86_64 `62.01 MB` / Universal `162.49 MB`) · [Companion v1.0.127](https://github.com/CoBuddyHQ/CoBuddyCompanion-Integration/releases/tag/v1.0.127) (ARM64 `58.03 MB` / x86_64 `63.30 MB` / Universal `165.66 MB`).
