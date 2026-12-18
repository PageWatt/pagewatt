-- Charges are Stripe invoices (Stripe emails them and keeps them in the customer portal).
-- stripe_id stays the payment intent (refunds, reconciliation); these point to the invoice.
ALTER TABLE charges ADD COLUMN stripe_invoice TEXT;
ALTER TABLE charges ADD COLUMN invoice_url TEXT;
