// Run against a locally running production build and a disposable test database.
// DATABASE_URL must identify a test database. No production data is used.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import { SignJWT } from 'jose';
import bcrypt from 'bcryptjs';
assert.match(process.env.DATABASE_URL ?? '', /test/, 'Use a disposable test database');
const db = new PrismaClient();
const base = process.env.TEST_BASE_URL || 'http://localhost:3000';
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/, 'Tests must target a local server');
const manifest = JSON.parse(await readFile('.next/server/server-reference-manifest.json', 'utf8'));
const ids = Object.fromEntries(Object.entries(manifest.node).map(([id, entry]) => [entry.exportedName, id]));
const prefix = `integration-${Date.now()}`;
let cookie;
async function action(name, args) {
  const response = await fetch(`${base}/reservations`, {
    method: 'POST', headers: { 'Next-Action': ids[name], 'Content-Type': 'text/plain', Cookie: cookie, Origin: base },
    body: JSON.stringify(args),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const row = body.split('\n').find(line => /^\d+:\{"ok":/.test(line));
  assert.ok(row, body);
  return JSON.parse(row.slice(row.indexOf(':') + 1));
}
try {
  const user = await db.user.create({ data: { username: prefix, name: 'Integration Test', passwordHash: await bcrypt.hash('Test-only-password-123', 4), role: 'ADMIN' } });
  const token = await new SignJWT({ username: user.username, name: user.name, role: user.role, language: 'EN' }).setSubject(user.id).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(process.env.AUTH_SECRET));
  cookie = `dh_session=${token}`;
  const room = await db.room.create({ data: { name: prefix, pricePerNight: 100 } });
  const space = await db.eventSpace.create({ data: { name: prefix } });
  const input = { type: 'STAY', guest: { firstName: prefix, lastName: 'Test' }, source: 'DIRECT', roomId: room.id, checkIn: '2027-01-10', checkOut: '2027-01-12', adults: 1, children: 0, basePrice: 100, extraCharges: 0, discount: 0, depositAmount: 0, paymentMethod: 'CASH' };
  const bookings = await Promise.all([action('createReservation', [input]), action('createReservation', [input])]);
  assert.equal(bookings.filter(r => r.ok).length, 1, 'Concurrent overlapping bookings must allow only one success');
  const reservation = bookings.find(r => r.ok);
  const payments = await Promise.all([action('addPayment', [reservation.id, 60, 'CASH']), action('addPayment', [reservation.id, 60, 'CASH'])]);
  assert.equal(payments.filter(r => r.ok).length, 1, 'Concurrent payments must not overpay');
  assert.equal((await action('addPayment', [reservation.id, -1, 'CASH'])).ok, false);
  assert.equal((await action('updateReservationStatus', [reservation.id, 'CHECKED_OUT'])).ok, false, 'Cannot check out before check-in');
  assert.equal((await action('updateReservationStatus', [reservation.id, 'CHECKED_IN'])).ok, true);
  assert.equal((await db.room.findUnique({ where: { id: room.id } })).status, 'OCCUPIED');
  const future = await action('createReservation', [{ ...input, checkIn: '2027-02-10', checkOut: '2027-02-12' }]);
  assert.equal(future.ok, true);
  assert.equal((await action('updateReservationStatus', [future.id, 'CANCELLED'])).ok, true);
  assert.equal((await db.room.findUnique({ where: { id: room.id } })).status, 'OCCUPIED', 'Cancelling future stays must not free occupied rooms');
  assert.equal((await action('updateReservationStatus', [reservation.id, 'CHECKED_OUT'])).ok, true);
  assert.equal((await db.room.findUnique({ where: { id: room.id } })).status, 'CLEANING');
  const event = { ...input, type: 'EVENT', eventType: 'DINNER', eventSpaceId: space.id, eventDate: '2027-03-10', eventStart: '10:00', eventEnd: '11:00', guestCount: 2, services: [], depositAmount: 100 };
  assert.equal((await action('createReservation', [event])).ok, true);
  assert.equal((await action('createReservation', [event])).ok, false, 'Fully paid events still block their slot');
  assert.equal((await action('createReservation', [{ ...event, eventStart: '11:00', eventEnd: '12:00' }])).ok, true, 'Back-to-back events are allowed');
  assert.equal((await action('createReservation', [{ ...event, eventStart: '25:00', eventEnd: '26:00' }])).ok, false);
  const provisional = await action('createReservation', [{ ...event, eventDate: '2027-04-01', tentativeDates: ['2027-04-02', '2027-04-03'], depositAmount: 20 }]);
  assert.equal(provisional.ok, true);
  let provisionalRow = await db.reservation.findUnique({ where: { id: provisional.id }, include: { payments: true } });
  assert.equal(provisionalRow.tentativeDates.length, 3);
  assert.equal(provisionalRow.payments.length, 1);
  assert.equal((await action('createReservation', [{ ...event, eventDate: '2027-04-02' }])).ok, false, 'Alternative dates block conflicts');
  assert.equal((await action('setEventDates', [provisional.id, ['2027-03-10']])).ok, false, 'Cannot select another booking’s date');
  assert.equal((await action('setEventDates', [provisional.id, ['2027-04-02']])).ok, true);
  provisionalRow = await db.reservation.findUnique({ where: { id: provisional.id }, include: { payments: true } });
  assert.equal(provisionalRow.tentativeDates.length, 0);
  assert.equal(provisionalRow.eventDate.toISOString().slice(0, 10), '2027-04-02');
  assert.equal(provisionalRow.payments.length, 1, 'Date confirmation must preserve one deposit');
  assert.equal((await action('createReservation', [{ ...event, eventDate: '2027-04-03' }])).ok, true, 'Unused options are released');
  assert.equal((await action('setEventDates', [provisional.id, ['invalid']])).ok, false);
  for (const path of ['/dashboard', '/reservations', '/rooms', '/finance', '/analytics', '/settings', '/profile']) {
    const response = await fetch(base + path, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200, path);
  }
  assert.equal((await fetch(base + '/api/rooms/available?checkIn=2027-01-01&checkOut=2027-01-02')).status, 401);
  await db.user.update({ where: { id: user.id }, data: { active: false } });
  assert.equal((await fetch(base + '/api/rooms/available?checkIn=2027-01-01&checkOut=2027-01-02', { headers: { Cookie: cookie } })).status, 401);
  const login = await fetch(base + '/login', { headers: { Cookie: cookie }, redirect: 'manual' });
  assert.equal(login.status, 200, 'Deactivated users can reach login without a redirect loop');
  console.log('PASS: concurrent bookings/payments, room lifecycle, paid-event conflicts, validation, protected pages, disabled-user access');
} finally {
  const guests = await db.guest.findMany({ where: { firstName: prefix }, select: { id: true } });
  const reservations = await db.reservation.findMany({ where: { guestId: { in: guests.map(g => g.id) } }, select: { id: true } });
  const reservationIds = reservations.map(r => r.id);
  await db.notification.deleteMany({ where: { reservationId: { in: reservationIds } } });
  await db.payment.deleteMany({ where: { reservationId: { in: reservationIds } } });
  await db.reservation.deleteMany({ where: { id: { in: reservationIds } } });
  await db.guest.deleteMany({ where: { firstName: prefix } });
  await db.room.deleteMany({ where: { name: prefix } });
  await db.eventSpace.deleteMany({ where: { name: prefix } });
  const users = await db.user.findMany({ where: { username: prefix }, select: { id: true } });
  await db.auditLog.deleteMany({ where: { userId: { in: users.map(u => u.id) } } });
  await db.user.deleteMany({ where: { username: prefix } });
  await db.$disconnect();
}
