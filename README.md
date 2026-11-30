# Dar Henani — Property Management System

A boutique guest-house PMS for Dar Henani: reservations (stays & events), rooms,
finance, and analytics, in one clean, fast, operational dashboard.

## Stack

- **Next.js** (App Router, TypeScript) + **Tailwind CSS v4** for a custom
  luxury/boutique design system (see `src/app/globals.css` for tokens)
- **Prisma** + **PostgreSQL** for data (guests, rooms, reservations, payments,
  expenses are the source of truth — nothing on the dashboard is hard-coded)
- **Recharts** for analytics, **Radix UI** primitives for dialogs/tabs

## Getting started

Set `DATABASE_URL` to your PostgreSQL connection string and `AUTH_SECRET` to a random secret (at least 32 bytes). Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` before seeding. Optional push notifications require `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`; reminder jobs require `CRON_SECRET`.

```bash
npm ci
npm run db:migrate         # applies PostgreSQL migrations
npm run seed               # creates the initial admin only; preserves existing data
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) — it redirects to `/dashboard`.

## Project structure

- `prisma/schema.prisma` — data model (User, Guest, Room, Reservation, Payment,
  Expense, PropertySettings). A `Reservation` covers both stays
  (`type = STAY`) and events (`type = EVENT`) — events don't need a room, stays
  don't need an event space.
- `src/app/(app)/*` — the six main sections: Dashboard, Reservations, Rooms,
  Finance, Analytics, Settings. Each has its own `page.tsx` (server component,
  real DB queries) and, where needed, `actions.ts` (server actions for
  mutations: create reservation, add payment, check-in/out, cancel, etc.)
- `src/lib/*` — shared query/aggregation helpers (dashboard KPIs, availability
  checks, finance/analytics aggregation) so every page reads from the same
  source of truth.
- `src/components/ui/*` — the shared design-system primitives (Button, Card,
  Badge, Dialog, Table, …), themed entirely off CSS variables.

## Business rules enforced

- No double-booking: room and event-space availability is checked against
  overlapping active reservations before a booking is created.
- Rooms marked Maintenance / Out of service can't be booked.
- Remaining balance is always `total − sum(payments)`, never a manually
  entered number.
- Cancelled reservations are kept in history, never deleted.

## Verification

Run `npm run lint`, `npm run typecheck`, and `npm run build`.

For integration checks, create a disposable PostgreSQL database with `test` in its
name, apply migrations to it, and start the production build with that database
and a test `AUTH_SECRET`. In another terminal, use the same environment values:

```bash
node tests/integration.mjs
```

The checks exercise real server actions, concurrent bookings and payments,
room state changes, paid-event availability, page rendering, and account access.
They create and clean up their own test records. Never use a production database.

## Provisional event dates

An event can hold up to 12 possible dates under one reservation. Add date options
when creating an event, or edit them on its detail page. All options block the
selected space during the event time (or the full day for imported events without
times). Choosing “Confirm this date” releases the other options and preserves the
same guest, price, payments, and reservation code. Client confirmation and date
confirmation are independent. Automatic event reminders wait for a final date.

Apply the `add_tentative_event_dates` migration before deploying this version.
