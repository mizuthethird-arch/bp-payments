CREATE TABLE payments (
  id             CHAR(36)                       NOT NULL PRIMARY KEY,
  venue_id       CHAR(36)                       NOT NULL,
  order_id       CHAR(36)                       NOT NULL,
  method         ENUM('cash', 'card_terminal')  NOT NULL,
  amount_cents   INT UNSIGNED                   NOT NULL,
  tendered_cents INT UNSIGNED                   NULL,
  change_cents   INT UNSIGNED                   NOT NULL DEFAULT 0,
  status         ENUM('succeeded')              NOT NULL DEFAULT 'succeeded',
  taken_by       CHAR(36)                       NOT NULL,
  taken_by_name  VARCHAR(120)                   NOT NULL,
  created_at     DATETIME(3)                    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_payments_order (venue_id, order_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
