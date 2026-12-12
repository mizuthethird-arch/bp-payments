# bp-payments

Payments service of Bar Praza. In v1 the bar charges at pickup with cash or its card terminal: the amount is typed by hand and there is no terminal integration. Express 5 on `@barpraza/service-kit`, MySQL 8.4, tests on real containers. Node 22, ESM, pnpm. Contract: `@barpraza/contracts`, `openapi/payments.yaml`.

## Routes

| Route                               | Access                                      | What it does                                                                                               |
| ----------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/orders/{id}/payments` | payments.collect + CSRF + `Idempotency-Key` | Records a `cash` or `card_terminal` payment in whole cents. Cash may send `tendered_cents` for the change. |
| `GET /api/v1/orders/{id}/payments`  | payments.collect                            | The payments of one order, oldest first, with `paid_cents`.                                                |

Every payment writes `payment.succeeded` (ordering marks the order paid from it) and an `audit.entry` through the outbox, in the same transaction. The same `Idempotency-Key` with the same body records the payment once.

## Overpay check

Before recording, payments reads the order from ordering (`GET /internal/orders/{id}/total`, service token with scope `orders.total`, 2 s timeout). The rules:

- Unknown order, or an order of another venue: 404 `not_found`.
- Ordering cannot answer (down, slow, bad answer): 503 `order_total_unavailable`, nothing is recorded.
- What the order has paid plus the new amount is above the order total: 422 `validation_error`. Paying exactly what is left is allowed. For cash, `tendered_cents` is only for the change and is not part of the check.

Settings: `ORDERING_URL`, `IDENTITY_URL` and `SERVICE_CLIENT_SECRET_FILE` (Docker secret `service_client_secret_payments`).

## Run the tests (Docker only)

```bash
sh scripts/docker-test.sh "pnpm coverage"
```

The script joins the bp-platform network to reach Verdaccio, mounts the Docker socket for Testcontainers and runs install and the command in `node:22-alpine`. Coverage must stay at 98%.

## Build the image

```bash
docker build --target runtime -t bp-payments .
```
