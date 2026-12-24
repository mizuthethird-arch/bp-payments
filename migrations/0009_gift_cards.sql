ALTER TABLE payments MODIFY method ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet', 'gift_card') NOT NULL;
ALTER TABLE refunds MODIFY method ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet', 'gift_card') NOT NULL;

ALTER TABLE payment_sessions ADD COLUMN purpose ENUM('order', 'gift_card') NOT NULL DEFAULT 'order' AFTER order_id;

CREATE TABLE gift_card_sales (
  id           CHAR(36)     NOT NULL PRIMARY KEY,
  venue_id     CHAR(36)     NOT NULL,
  gift_card_id CHAR(36)     NOT NULL,
  method       ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet') NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  sold_by      CHAR(36)     NOT NULL,
  sold_by_name VARCHAR(120) NOT NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_gift_card_sales_card (gift_card_id),
  KEY idx_gift_card_sales_day (venue_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
