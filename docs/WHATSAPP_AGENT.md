# WhatsApp AI assistant (KadeHub COD)

Each COD business connects its own WhatsApp Business number. Claude answers customers from that business's items, fills a cart, collects the delivery details and sends an **order request**. A person approves the request, and only then is a real COD order created, through the same `CodService.createOrder` the Orders page uses (invoice number, plan limit and audit log all apply).

The page is **cod.kadehub.com/whatsapp**, with three tabs: Chats, Order requests and Settings. The AI is off for every business until its owner connects a number and turns it on.

## How it works

```
Meta webhook -> POST /api/whatsapp/webhook (signature checked with the business's app secret)
             -> wa_message (one row per WhatsApp message id) + wa_chat
             -> wa_job "respond" (6 s debounce, so a burst of messages gets one reply)
             -> worker (every 3 s): Claude tool loop over the business's catalogue
             -> outgoing message: pending_approval (approve mode) or queued (auto mode)
             -> wa_job "send" -> WhatsApp Cloud API
order request (wa_order_draft) -> staff approves -> CodService.createOrder -> confirmation to the customer
```

| Area | Code |
|---|---|
| Schema | `backend/src/database/migrations-whatsapp-agent.ts` (migration `500_whatsapp_agent`) |
| Cloud API, webhook parsing, signature | `backend/src/modules/whatsapp-agent/wa-cloud-api.ts` |
| Token encryption | `wa-secrets.ts` |
| Cart, prices, delivery, language helpers (no I/O) | `wa-pure.ts` |
| System prompt and rules | `wa-prompts.ts` |
| Tools Claude can call | `wa-tools.ts` |
| Tool loop | `wa-agent.ts` |
| Ingest, reply, budget, send | `wa-engine.service.ts` |
| Order requests → COD orders | `wa-orders.service.ts` |
| Inbox, settings, connect | `wa-admin.service.ts` |
| Queue and worker | `wa-jobs.ts`, `wa-worker.service.ts` |
| HTTP | `wa.controller.ts` |
| Dashboard | `frontend/src/app/cod/whatsapp`, `frontend/src/components/cod/whatsapp` |

### What Claude can and cannot do

Tools: `search_products`, `get_product`, `send_product_photo`, `cart_add`, `cart_set_quantity`, `cart_view`, `cart_clear`, `set_delivery_details`, `submit_order`, `check_order_status`, `remember_customer`, `escalate_to_human`. All are strict and scoped to the business that owns the chat.

- Prices come only from the item's selling price in the database. Cost prices are never read.
- Claude cannot create, confirm or cancel an order. `submit_order` only stores a request for staff.
- `check_order_status` only sees orders whose customer phone matches the chat's WhatsApp number.
- Product photos are sent from the item's own image, never from a URL the model writes.
- When Claude doesn't know, a request is out of scope, the model refuses, or the tool loop runs long, the chat is handed to a person and marked **Needs you**.

### Safety limits

- **Approve mode is the default.** Every AI reply waits in the inbox until someone sends, edits or discards it. The owner can switch to automatic replies.
- **Monthly budget per business** (default $10, highest `WA_MAX_MONTHLY_BUDGET_USD`). When it's reached, the AI stops and chats are flagged for a person.
- **Hourly reply cap per chat** (default 20). Past it, the chat is handed to a person.
- **24-hour window.** WhatsApp only delivers free-form messages within 24 hours of the customer's last message. Sends after that are refused and the reply box is disabled.
- **Exactly once.** Approving an order request claims it first (`awaiting_staff → creating`), and the COD order carries `[WA-ORDER:<id>]` in its notes, so a double click, a second tab or a retry after a crash never creates two orders.
- **Taking over.** When staff reply or press **Take over**, the AI stops for that chat and its unsent drafts are discarded. **Hand back to AI** resumes from the next customer message.
- Access tokens and app secrets are stored AES-256-GCM encrypted and never returned by the API.

### Who sees what

| Capability | Default roles | Allows |
|---|---|---|
| `whatsapp` | Admin (owner), cashier | Inbox, replies, approving AI replies, viewing order requests |
| `orders_create` | Admin, cashier (unchanged) | Approving or rejecting order requests |
| `whatsapp_settings` | Admin only | Connecting the number, AI settings, budget |

## Server setup

Add to `backend/.env`:

| Variable | Required | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes, for AI replies | KadeHub's key. All businesses' usage is billed here and metered per business in `wa_ai_usage`. Without it, messages still arrive and staff can reply. |
| `WA_SECRET_KEY` | yes | Encrypts each business's Meta token and app secret. Random, 32+ characters: `openssl rand -hex 32`. Falls back to `COD_COURIER_SECRET`. Changing it means every business reconnects. |
| `PUBLIC_API_URL` | yes | Public API base, e.g. `https://api.kadehub.com/api`. Used for the callback URL shown in Settings. |
| `WA_MAX_MONTHLY_BUDGET_USD` | no (100) | Highest monthly AI budget a business can choose. |
| `WHATSAPP_GRAPH_VERSION` | no (`v24.0`) | Graph API version. |
| `WA_WORKER` | no | `off` stops the in-process worker on this instance. Run exactly one worker if you scale out. |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | no | Only for a single platform-wide Meta app. Per-business values are used first. |

The API must be started with raw bodies kept (`rawBody: true` in `main.ts`, already set) so webhook signatures can be checked. Run migrations as usual; `500_whatsapp_agent` creates `wa_account`, `wa_chat`, `wa_message`, `wa_order_draft`, `wa_job` and `wa_ai_usage` on Postgres and MySQL/MariaDB.

## Connecting a business (the owner does this in Settings)

1. At developers.facebook.com, create an app of type **Business** and add the **WhatsApp** product.
2. Add the business's phone number under **WhatsApp → API setup** and verify it.
3. Create a **System user** in Meta Business Settings, give it the app and the WhatsApp account, and generate a **permanent token** with `whatsapp_business_messaging` and `whatsapp_business_management`.
4. In **WhatsApp → Configuration**, paste the **Callback URL** and **Verify token** from KadeHub Settings, then subscribe to the **messages** field.
5. In KadeHub Settings, enter the Phone number ID, the WhatsApp Business Account ID, the token and the app secret (**App settings → Basic**) and press **Connect**. KadeHub checks the details with Meta and subscribes the app to the number.
6. Fill in **Business facts for the AI** (delivery time, exchanges, payment), check the delivery charge, then turn the AI on. Keep **I approve every reply first** until you trust its answers.

## Tests

```
cd backend
npx jest src/modules/whatsapp-agent            # unit tests, no database
WA_TEST_MYSQL_URL=mysql://root@127.0.0.1:3306/wa_test npx jest src/modules/whatsapp-agent/__tests__/integration.spec.ts
WA_TEST_PG_URL=postgresql://postgres@127.0.0.1:5432/wa_test npx jest src/modules/whatsapp-agent/__tests__/integration.spec.ts
```

The integration tests refuse a database whose name doesn't contain `test`. They use fake Claude, WhatsApp and COD services, so they make no network calls.

## Not built yet

- Template messages, which are needed to message a customer more than 24 hours after their last message.
- Voice notes are not transcribed. The AI asks the customer to type.
- Gating by plan. Every COD plan currently has the feature.
