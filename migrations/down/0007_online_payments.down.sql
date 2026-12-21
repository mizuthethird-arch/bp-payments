DROP TABLE provider_events;
DROP TABLE payment_sessions;
ALTER TABLE refunds MODIFY method ENUM('cash', 'card_terminal') NOT NULL;
ALTER TABLE payments MODIFY method ENUM('cash', 'card_terminal') NOT NULL;
