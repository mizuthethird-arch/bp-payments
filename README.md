# bp-payments

Payments service of Bar Praza. In v1 the bar charges at pickup with cash or its card terminal: the amount is typed by hand and there is no terminal integration. Express 5 on `@barpraza/service-kit`, MySQL 8.4, tests on real containers. Node 22, ESM, pnpm. Contract: `@barpraza/contracts`, `openapi/payments.yaml`.

## Routes

| Route                               | Access                                      | What it does                                                                                               |
| ----------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/orders/{id}/payments` | payments.collect + CSRF + `Idempotency-Key` | Records a `cash` or `card_terminal` payment in whole cents. Cash may send `tendered_cents` for the change. |
| `GET /api/v1/orders/{id}/payments`  | payments.collect                            | The payments of one order, oldest first, with `paid_cents`.                                                |
| `GET /api/v1/orders/{id}/bill`      | payments.collect                            | Total, paid, comped and due of an order, with its lines, comps and the open split.                         |
| `POST /api/v1/orders/{id}/split`    | payments.collect + CSRF + `Idempotency-Key` | Splits what is left to pay into parts: `equal`, `amount` or `items`.                                       |
| `DELETE /api/v1/orders/{id}/split`  | payments.collect + CSRF                     | Cancels the open split while none of its parts is paid.                                                    |
| `POST /api/v1/orders/{id}/comps`    | payments.comp + CSRF + `Idempotency-Key`    | An invitación or discount: `lines`, `percent` or `amount`, with a reason.                                  |
| `GET /internal/payments/history`    | service token `payments.history`            | Every payment with its refunds, a page at a time, for the reports rebuild.                                 |

Every payment writes `payment.succeeded` (ordering marks the order paid from it) and an `audit.entry` through the outbox, in the same transaction. The same `Idempotency-Key` with the same body records the payment once.

## Open shift

A payment needs an open shift of the venue: without one, `POST /orders/{id}/payments` answers 409 `no_open_shift` and records nothing. Recording a payment holds a shared lock on the open shift row, so closing the shift waits for the payments in flight and its totals never miss one.

## History for reports

`GET /internal/payments/history?after=&limit=` is for a service token with the `payments.history` scope; a staff cookie is refused. It pages through the payments of every venue ordered by id, 1 to 500 at a time (500 by default). Each payment carries its refunds and the Madrid business day of the payment and of each refund. `next_cursor` is sent as `after` for the next page and is `null` on the last one.

## Overpay check

Before recording, payments reads the order from ordering (`GET /internal/orders/{id}/total`, service token with scope `orders.total`, 2 s timeout). The rules:

- Unknown order, or an order of another venue: 404 `not_found`.
- Ordering cannot answer (down, slow, bad answer): 503 `order_total_unavailable`, nothing is recorded.
- What the order has paid plus the new amount is above the order total: 422 `validation_error`. Paying exactly what is left is allowed. For cash, `tendered_cents` is only for the change and is not part of the check.

Settings: `ORDERING_URL`, `IDENTITY_URL` and `SERVICE_CLIENT_SECRET_FILE` (Docker secret `service_client_secret_payments`).

## Split bills and comps

Everything is in whole cents and always works on what is left to pay: the order total minus what is paid minus what is comped.

- `equal` divides it between 2 and 12 people. The first part carries the cents left over by the division.
- `amount` takes 2 to 12 amounts that add up to exactly what is left.
- `items` takes 2 to 12 groups of lines. Every unit of every line goes to exactly one group, and the order must have no payments or comps yet.
- A new split replaces the open one while none of its parts is paid. Once a part is paid the split can be neither replaced nor cancelled.
- A part is paid with `POST /orders/{id}/payments` and `split_part_id`, for exactly the amount of the part. The last paid part settles the split. While a split is open, a payment without `split_part_id` is refused with 409 `split_open`.
- A comp is refused while a split is open (409 `split_open`). A percent is rounded down, a line can be comped only for the units not comped before, and a comp is never above what is left to pay. It writes `payment.comped` with `settled: true` when nothing is left.
- Payments, splits and comps of one order take the same row lock (`order_locks`), so parallel requests are checked one after the other.

## Gift cards

bp-growth owns the cards and their balance. This service only moves the money, for a service token with `payments.gift`.

- `POST /internal/gift-cards/{id}/session` opens the payment page of a card. The provider webhook publishes `gift_card.paid`, once.
- `POST /internal/gift-cards/{id}/sale` records a card sold at the bar for cash or on the terminal. It needs an open shift and counts in its totals.
- `POST /internal/orders/{id}/gift-payments` pays an order with a card: the smaller of `max_cents` and what is left. Repeating the same `payment_id` answers the same payment.
- On `order.cancelled` the money that gift cards paid is refunded to them: `payment.refunded` with the method `gift_card`.

## Run the tests (Docker only)

```bash
sh scripts/docker-test.sh "pnpm coverage"
```

The script joins the bp-platform network to reach Verdaccio, mounts the Docker socket for Testcontainers and runs install and the command in `node:22-alpine`. Coverage must stay at 98%.

## Build the image

```bash
docker build --target runtime -t bp-payments .
```
