-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "CustomerAccountStatus" AS ENUM ('active', 'deactivated', 'suspended', 'deleted', 'under_review', 'policy_violation');

-- CreateEnum
CREATE TYPE "CustomerKycStatus" AS ENUM ('unverified', 'pending', 'verified', 'rejected');

-- CreateEnum
CREATE TYPE "CustomerKycDocType" AS ENUM ('AADHAAR', 'PAN', 'PASSPORT', 'DL', 'DRIVING_LICENSE', 'VOTER_ID');

-- CreateEnum
CREATE TYPE "CustomerBookingStatus" AS ENUM ('pending', 'accepted', 'declined', 'counter_proposed', 'payment_pending', 'confirmed', 'cancelled', 'in_progress', 'completed', 'disputed', 'refunded', 'expired');

-- CreateEnum
CREATE TYPE "CustomerSessionStatus" AS ENUM ('upcoming', 'pre_arrival', 'checked_in', 'active', 'extending', 'completed', 'cancelled', 'no_show', 'disputed');

-- CreateEnum
CREATE TYPE "CustomerPaymentStatus" AS ENUM ('pending', 'completed', 'failed', 'refunded');

-- CreateEnum
CREATE TYPE "CustomerTransactionType" AS ENUM ('add_money', 'session_payment', 'refund', 'platform_fee', 'tip', 'escrow_hold', 'escrow_release', 'withdrawal');

-- CreateEnum
CREATE TYPE "CustomerTransactionStatus" AS ENUM ('pending', 'completed', 'failed', 'processing');

-- CreateEnum
CREATE TYPE "CustomerSupportTicketStatus" AS ENUM ('open', 'in_progress', 'resolved', 'closed');

-- CreateEnum
CREATE TYPE "CustomerSOSStatus" AS ENUM ('active', 'resolved');

-- CreateEnum
CREATE TYPE "CustomerIncidentStatus" AS ENUM ('submitted', 'under_review', 'resolved', 'closed');

-- CreateEnum
CREATE TYPE "MessageSenderType" AS ENUM ('customer', 'companion', 'concierge', 'system');

-- CreateEnum
CREATE TYPE "CustomerPaymentMethodType" AS ENUM ('upi', 'card', 'netbanking', 'wallet', 'bank_account');

-- CreateEnum
CREATE TYPE "RazorpayOrderStatus" AS ENUM ('created', 'attempted', 'paid', 'failed');

-- CreateTable
CREATE TABLE "customers" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL DEFAULT '+91',
    "name" TEXT,
    "bio" TEXT,
    "age" INTEGER,
    "dob" TEXT,
    "gender" TEXT,
    "city" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "locationAddress" TEXT,
    "locationPermissionGranted" BOOLEAN NOT NULL DEFAULT false,
    "photoUrl" TEXT,
    "interests" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "spokenLanguages" TEXT[] DEFAULT ARRAY['English', 'Hindi']::TEXT[],
    "kycStatus" "CustomerKycStatus" NOT NULL DEFAULT 'unverified',
    "accountStatus" "CustomerAccountStatus" NOT NULL DEFAULT 'active',
    "isOnboardingComplete" BOOLEAN NOT NULL DEFAULT false,
    "onboardingStep" TEXT NOT NULL DEFAULT 'legal_consent',
    "tosAccepted" BOOLEAN NOT NULL DEFAULT false,
    "tosAcceptedAt" TIMESTAMP(3),
    "privacyAccepted" BOOLEAN NOT NULL DEFAULT false,
    "privacyAcceptedAt" TIMESTAMP(3),
    "communityGuidelinesAccepted" BOOLEAN NOT NULL DEFAULT false,
    "communityGuidelinesAcceptedAt" TIMESTAMP(3),
    "safetyAgreementAccepted" BOOLEAN NOT NULL DEFAULT false,
    "safetyAgreementAcceptedAt" TIMESTAMP(3),
    "fcmToken" TEXT,
    "referralCode" TEXT,
    "referredBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_refresh_tokens" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "deviceInfo" TEXT,
    "ipAddress" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_otps" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "otp" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_otps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_kyc" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "docType" "CustomerKycDocType" NOT NULL DEFAULT 'AADHAAR',
    "docNumber" TEXT,
    "legalName" TEXT,
    "frontDocUrl" TEXT,
    "backDocUrl" TEXT,
    "selfieUrl" TEXT,
    "livenessUrl" TEXT,
    "status" "CustomerKycStatus" NOT NULL DEFAULT 'unverified',
    "rejectionReason" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_kyc_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_settings" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'en',
    "notificationsEnabled" BOOLEAN NOT NULL DEFAULT true,
    "bookingNotifications" BOOLEAN NOT NULL DEFAULT true,
    "chatNotifications" BOOLEAN NOT NULL DEFAULT true,
    "safetyNotifications" BOOLEAN NOT NULL DEFAULT true,
    "walletNotifications" BOOLEAN NOT NULL DEFAULT true,
    "marketingNotifications" BOOLEAN NOT NULL DEFAULT false,
    "appLockEnabled" BOOLEAN NOT NULL DEFAULT false,
    "locationSharingEnabled" BOOLEAN NOT NULL DEFAULT true,
    "isIncognito" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_trusted_contacts" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "maskedPhone" TEXT,
    "shareLocation" BOOLEAN NOT NULL DEFAULT false,
    "relationship" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_trusted_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_favorites" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "companionId" TEXT NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_favorites_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_bookings" (
    "id" TEXT NOT NULL,
    "bookingRef" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "companionId" TEXT NOT NULL,
    "companionName" TEXT,
    "activityId" TEXT,
    "activityName" TEXT NOT NULL,
    "activityIcon" TEXT,
    "venueId" TEXT,
    "venueName" TEXT NOT NULL,
    "venueAddress" TEXT,
    "venueArea" TEXT,
    "venueCity" TEXT,
    "venueType" TEXT,
    "meetingPoint" TEXT,
    "landmark" TEXT,
    "isApproved" BOOLEAN NOT NULL DEFAULT true,
    "date" TIMESTAMP(3) NOT NULL,
    "time" TEXT NOT NULL,
    "durationHours" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "specialInstructions" TEXT,
    "status" "CustomerBookingStatus" NOT NULL DEFAULT 'pending',
    "baseRate" DOUBLE PRECISION NOT NULL,
    "durationMultiplier" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "baseTotal" DOUBLE PRECISION NOT NULL,
    "platformFee" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "totalAmount" DOUBLE PRECISION NOT NULL,
    "counterDate" TIMESTAMP(3),
    "counterTime" TEXT,
    "counterVenueName" TEXT,
    "counterDurationHours" DOUBLE PRECISION,
    "counterTotalAmount" DOUBLE PRECISION,
    "counterMessage" TEXT,
    "cancelReason" TEXT,
    "declineReason" TEXT,
    "paymentStatus" "CustomerPaymentStatus" NOT NULL DEFAULT 'pending',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_sessions" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "companionId" TEXT NOT NULL,
    "status" "CustomerSessionStatus" NOT NULL DEFAULT 'upcoming',
    "passCode" TEXT,
    "checkInTime" TIMESTAMP(3),
    "checkOutTime" TIMESTAMP(3),
    "totalMinutes" INTEGER,
    "extensionMinutes" INTEGER NOT NULL DEFAULT 0,
    "tipAmount" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_wallets" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "balance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "pendingRefunds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "escrowHeld" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_transactions" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "bookingId" TEXT,
    "type" "CustomerTransactionType" NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "description" TEXT NOT NULL,
    "paymentSource" TEXT,
    "referenceId" TEXT,
    "status" "CustomerTransactionStatus" NOT NULL DEFAULT 'completed',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_payment_methods" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "type" "CustomerPaymentMethodType" NOT NULL,
    "title" TEXT NOT NULL,
    "sub" TEXT,
    "icon" TEXT,
    "maskedNumber" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "razorpayToken" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_payment_methods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_razorpay_orders" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "bookingId" TEXT,
    "orderId" TEXT NOT NULL,
    "paymentId" TEXT,
    "signature" TEXT,
    "amount" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "receipt" TEXT,
    "description" TEXT,
    "status" "RazorpayOrderStatus" NOT NULL DEFAULT 'created',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_razorpay_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_conversations" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "companionId" TEXT,
    "bookingId" TEXT,
    "isConcierge" BOOLEAN NOT NULL DEFAULT false,
    "lastMessage" TEXT,
    "lastMessageAt" TIMESTAMP(3),
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_messages" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "senderType" "MessageSenderType" NOT NULL,
    "senderId" TEXT NOT NULL,
    "text" TEXT,
    "attachmentUrl" TEXT,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_notifications" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "icon" TEXT,
    "iconColor" TEXT,
    "route" TEXT,
    "stack" TEXT,
    "routeParams" JSONB,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_sos" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "sessionId" TEXT,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "status" "CustomerSOSStatus" NOT NULL DEFAULT 'active',
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_sos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_incidents" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "companionId" TEXT,
    "bookingId" TEXT,
    "incidentType" TEXT,
    "description" TEXT NOT NULL,
    "evidenceUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "CustomerIncidentStatus" NOT NULL DEFAULT 'submitted',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_session_feedbacks" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "sentiment" TEXT NOT NULL,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_session_feedbacks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_support_tickets" (
    "id" TEXT NOT NULL,
    "ticketRef" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "status" "CustomerSupportTicketStatus" NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_support_messages" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "senderType" "MessageSenderType" NOT NULL,
    "senderId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_support_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_reviews" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "companionId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,
    "comment" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "punctuality" DOUBLE PRECISION,
    "communication" DOUBLE PRECISION,
    "behavior" DOUBLE PRECISION,
    "isPublic" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_disputes" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_blocks" (
    "id" TEXT NOT NULL,
    "blockerId" TEXT NOT NULL,
    "blockedId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customers_phone_key" ON "customers"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "customers_referralCode_key" ON "customers"("referralCode");

-- CreateIndex
CREATE UNIQUE INDEX "customer_refresh_tokens_token_key" ON "customer_refresh_tokens"("token");

-- CreateIndex
CREATE INDEX "customer_otps_phone_idx" ON "customer_otps"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "customer_kyc_customerId_key" ON "customer_kyc"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_settings_customerId_key" ON "customer_settings"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_favorites_customerId_companionId_key" ON "customer_favorites"("customerId", "companionId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_bookings_bookingRef_key" ON "customer_bookings"("bookingRef");

-- CreateIndex
CREATE INDEX "customer_bookings_customerId_idx" ON "customer_bookings"("customerId");

-- CreateIndex
CREATE INDEX "customer_bookings_companionId_idx" ON "customer_bookings"("companionId");

-- CreateIndex
CREATE INDEX "customer_bookings_status_idx" ON "customer_bookings"("status");

-- CreateIndex
CREATE INDEX "customer_sessions_customerId_idx" ON "customer_sessions"("customerId");

-- CreateIndex
CREATE INDEX "customer_sessions_companionId_idx" ON "customer_sessions"("companionId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_sessions_bookingId_customerId_key" ON "customer_sessions"("bookingId", "customerId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_wallets_customerId_key" ON "customer_wallets"("customerId");

-- CreateIndex
CREATE INDEX "customer_transactions_customerId_idx" ON "customer_transactions"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_razorpay_orders_orderId_key" ON "customer_razorpay_orders"("orderId");

-- CreateIndex
CREATE INDEX "customer_conversations_customerId_idx" ON "customer_conversations"("customerId");

-- CreateIndex
CREATE INDEX "customer_messages_conversationId_idx" ON "customer_messages"("conversationId");

-- CreateIndex
CREATE INDEX "customer_notifications_customerId_idx" ON "customer_notifications"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_session_feedbacks_sessionId_key" ON "customer_session_feedbacks"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_support_tickets_ticketRef_key" ON "customer_support_tickets"("ticketRef");

-- CreateIndex
CREATE UNIQUE INDEX "customer_reviews_customerId_bookingId_key" ON "customer_reviews"("customerId", "bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_blocks_blockerId_blockedId_key" ON "customer_blocks"("blockerId", "blockedId");

-- AddForeignKey
ALTER TABLE "customer_refresh_tokens" ADD CONSTRAINT "customer_refresh_tokens_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_kyc" ADD CONSTRAINT "customer_kyc_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_settings" ADD CONSTRAINT "customer_settings_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_trusted_contacts" ADD CONSTRAINT "customer_trusted_contacts_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_favorites" ADD CONSTRAINT "customer_favorites_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_bookings" ADD CONSTRAINT "customer_bookings_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_wallets" ADD CONSTRAINT "customer_wallets_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_transactions" ADD CONSTRAINT "customer_transactions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_transactions" ADD CONSTRAINT "customer_transactions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_payment_methods" ADD CONSTRAINT "customer_payment_methods_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_razorpay_orders" ADD CONSTRAINT "customer_razorpay_orders_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_razorpay_orders" ADD CONSTRAINT "customer_razorpay_orders_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_messages" ADD CONSTRAINT "customer_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "customer_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_notifications" ADD CONSTRAINT "customer_notifications_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sos" ADD CONSTRAINT "customer_sos_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_incidents" ADD CONSTRAINT "customer_incidents_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_session_feedbacks" ADD CONSTRAINT "customer_session_feedbacks_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "customer_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_session_feedbacks" ADD CONSTRAINT "customer_session_feedbacks_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_support_tickets" ADD CONSTRAINT "customer_support_tickets_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_support_messages" ADD CONSTRAINT "customer_support_messages_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "customer_support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_reviews" ADD CONSTRAINT "customer_reviews_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_reviews" ADD CONSTRAINT "customer_reviews_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_disputes" ADD CONSTRAINT "customer_disputes_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_blocks" ADD CONSTRAINT "customer_blocks_blockerId_fkey" FOREIGN KEY ("blockerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_blocks" ADD CONSTRAINT "customer_blocks_blockedId_fkey" FOREIGN KEY ("blockedId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

