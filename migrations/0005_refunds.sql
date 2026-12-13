CREATE TABLE refunds (
  id               CHAR(36)                      NOT NULL PRIMARY KEY,
  venue_id         CHAR(36)                      NOT NULL,
  payment_id       CHAR(36)                      NOT NULL,
  order_id         CHAR(36)                      NOT NULL,
  method           ENUM('cash', 'card_terminal') NOT NULL,
  amount_cents     INT UNSIGNED                  NOT NULL,
  reason           VARCHAR(200)                  NOT NULL,
  refunded_by      CHAR(36)                      NOT NULL,
  refunded_by_name VARCHAR(120)                  NOT NULL,
  created_at       DATETIME(3)                   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_refunds_payment (venue_id, payment_id, created_at),
  CONSTRAINT fk_refunds_payment FOREIGN KEY (payment_id) REFERENCES payments (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
