CREATE TABLE shifts (
  id                 CHAR(36)     NOT NULL PRIMARY KEY,
  venue_id           CHAR(36)     NOT NULL,
  business_date      DATE         NOT NULL,
  opened_by          CHAR(36)     NOT NULL,
  opened_by_name     VARCHAR(120) NOT NULL,
  opened_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  float_cents        INT UNSIGNED NOT NULL,
  closed_by          CHAR(36)     NULL,
  closed_by_name     VARCHAR(120) NULL,
  closed_at          DATETIME(3)  NULL,
  counted_cash_cents INT UNSIGNED NULL,
  expected_cash_cents INT         NULL,
  difference_cents   INT          NULL,
  note               VARCHAR(200) NULL,
  UNIQUE KEY uq_shifts_day (venue_id, business_date),
  KEY idx_shifts_open (venue_id, closed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
