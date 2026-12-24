DROP TABLE gift_card_sales;
DELETE FROM payment_sessions WHERE purpose = 'gift_card';
ALTER TABLE payment_sessions DROP COLUMN purpose;
DELETE FROM refunds WHERE method = 'gift_card';
DELETE FROM payments WHERE method = 'gift_card';
ALTER TABLE refunds MODIFY method ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet') NOT NULL;
ALTER TABLE payments MODIFY method ENUM('cash', 'card_terminal', 'card_online', 'bizum', 'wallet') NOT NULL;
