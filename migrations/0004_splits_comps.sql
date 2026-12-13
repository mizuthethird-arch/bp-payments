CREATE TABLE order_locks (
  order_id CHAR(36) NOT NULL PRIMARY KEY,
  venue_id CHAR(36) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE bill_splits (
  id              CHAR(36)                           NOT NULL PRIMARY KEY,
  venue_id        CHAR(36)                           NOT NULL,
  order_id        CHAR(36)                           NOT NULL,
  mode            ENUM('equal', 'items', 'amount')   NOT NULL,
  total_cents     INT UNSIGNED                       NOT NULL,
  status          ENUM('open', 'settled', 'cancelled') NOT NULL DEFAULT 'open',
  created_by      CHAR(36)                           NOT NULL,
  created_by_name VARCHAR(120)                       NOT NULL,
  created_at      DATETIME(3)                        NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_splits_order (venue_id, order_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE bill_split_parts (
  id           CHAR(36)         NOT NULL PRIMARY KEY,
  split_id     CHAR(36)         NOT NULL,
  position     TINYINT UNSIGNED NOT NULL,
  label        VARCHAR(40)      NULL,
  amount_cents INT UNSIGNED     NOT NULL,
  `lines`      JSON             NULL,
  payment_id   CHAR(36)         NULL,
  UNIQUE KEY uq_parts_position (split_id, position),
  UNIQUE KEY uq_parts_payment (payment_id),
  CONSTRAINT fk_parts_split FOREIGN KEY (split_id) REFERENCES bill_splits (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE payments
  ADD COLUMN split_part_id CHAR(36) NULL AFTER status,
  ADD UNIQUE KEY uq_payments_part (split_part_id);

CREATE TABLE comps (
  id            CHAR(36)                                                   NOT NULL PRIMARY KEY,
  venue_id      CHAR(36)                                                   NOT NULL,
  order_id      CHAR(36)                                                   NOT NULL,
  kind          ENUM('lines', 'percent', 'amount')                         NOT NULL,
  amount_cents  INT UNSIGNED                                               NOT NULL,
  reason        ENUM('regular_customer', 'long_wait', 'bar_error', 'staff') NOT NULL,
  `lines`       JSON                                                       NULL,
  given_by      CHAR(36)                                                   NOT NULL,
  given_by_name VARCHAR(120)                                               NOT NULL,
  created_at    DATETIME(3)                                                NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_comps_order (venue_id, order_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
