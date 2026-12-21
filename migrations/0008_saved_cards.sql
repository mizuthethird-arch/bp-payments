CREATE TABLE card_setups (
  id                CHAR(36)               NOT NULL PRIMARY KEY,
  venue_id          CHAR(36)               NOT NULL,
  customer_id       CHAR(36)               NOT NULL,
  provider          VARCHAR(20)            NOT NULL,
  provider_setup_id VARCHAR(100)           NOT NULL,
  status            ENUM('open', 'saved')  NOT NULL DEFAULT 'open',
  created_at        DATETIME(3)            NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_card_setups_provider (provider, provider_setup_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE saved_payment_methods (
  id              CHAR(36)     NOT NULL PRIMARY KEY,
  venue_id        CHAR(36)     NOT NULL,
  customer_id     CHAR(36)     NOT NULL,
  provider        VARCHAR(20)  NOT NULL,
  provider_pm_id  VARCHAR(100) NOT NULL,
  brand           VARCHAR(20)  NOT NULL,
  last4           CHAR(4)      NOT NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  removed_at      DATETIME(3)  NULL,
  detached_at     DATETIME(3)  NULL,
  detach_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  UNIQUE KEY uq_saved_payment_methods_provider (provider, provider_pm_id),
  KEY idx_saved_payment_methods_customer (venue_id, customer_id, removed_at),
  KEY idx_saved_payment_methods_detach (removed_at, detached_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
