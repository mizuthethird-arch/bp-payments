ALTER TABLE payments MODIFY method ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet') NOT NULL;
ALTER TABLE refunds MODIFY method ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet') NOT NULL;

CREATE TABLE payment_sessions (
  id                  CHAR(36)                            NOT NULL PRIMARY KEY,
  venue_id            CHAR(36)                            NOT NULL,
  order_id            CHAR(36)                            NOT NULL,
  provider            VARCHAR(20)                         NOT NULL,
  provider_session_id VARCHAR(100)                        NOT NULL,
  redirect_url        VARCHAR(500)                        NOT NULL,
  amount_cents        INT UNSIGNED                        NOT NULL,
  status              ENUM('open', 'succeeded', 'failed') NOT NULL DEFAULT 'open',
  payment_id          CHAR(36)                            NULL,
  created_at          DATETIME(3)                         NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3)                         NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_payment_sessions_order (venue_id, order_id),
  UNIQUE KEY uq_payment_sessions_provider (provider, provider_session_id),
  KEY idx_payment_sessions_payment (payment_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE provider_events (
  provider    VARCHAR(20)  NOT NULL,
  event_id    VARCHAR(100) NOT NULL,
  received_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (provider, event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
