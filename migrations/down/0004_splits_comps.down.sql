DROP TABLE comps;
ALTER TABLE payments DROP KEY uq_payments_part, DROP COLUMN split_part_id;
DROP TABLE bill_split_parts;
DROP TABLE bill_splits;
DROP TABLE order_locks;
