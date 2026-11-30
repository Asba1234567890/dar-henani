"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { generateReservationCode, isRoomAvailable, isEventSpaceAvailable } from "@/lib/reservations";
import { authorize } from "@/lib/auth/guards";
import { logAudit } from "@/lib/audit";
import { getDictionary } from "@/lib/i18n/get-dictionary";
import { sendPushToUser } from "@/lib/push";

const guestSchema = z.object({
  firstName: z.string().trim().min(1, "First name is required"),
  lastName: z.string().trim().min(1, "Last name is required"),
  phone: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  idNumber: z.string().optional(),
});

const baseSchema = z.object({
  guest: guestSchema,
  source: z.enum(["BOOKING_COM", "AIRBNB", "PHONE", "WHATSAPP", "DIRECT", "WALK_IN", "OTHER"]),
  basePrice: z.number().min(0),
  extraCharges: z.number().min(0).default(0),
  discount: z.number().min(0).default(0),
  depositAmount: z.number().min(0).default(0),
  paymentMethod: z.enum(["CASH", "CARD", "BANK_TRANSFER", "OTHER"]).default("CASH"),
  notes: z.string().optional(),
});

const staySchema = baseSchema.extend({
  type: z.literal("STAY"),
  roomId: z.string().min(1, "Room is required"),
  checkIn: z.string().refine((v) => !Number.isNaN(new Date(v).getTime()), "Invalid check-in date"),
  checkOut: z.string().refine((v) => !Number.isNaN(new Date(v).getTime()), "Invalid check-out date"),
  adults: z.number().int().min(1).default(1),
  children: z.number().int().min(0).default(0),
});

const eventSchema = baseSchema.extend({
  type: z.literal("EVENT"),
  eventType: z.enum(["WEDDING", "HENNA", "BIRTHDAY", "ENGAGEMENT", "CORPORATE", "PRIVATE_EVENT", "DINNER", "PHOTOSHOOT", "OTHER"]),
  eventName: z.string().optional(),
  eventSpaceId: z.string().min(1, "Event space is required"),
  tentativeDates: z.array(z.iso.date()).max(11).default([]),
  eventDate: z.string().refine((v) => !Number.isNaN(new Date(v).getTime()), "Invalid event date"),
  eventStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Invalid start time"),
  eventEnd: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Invalid end time"),
  guestCount: z.number().int().min(1),
  services: z.array(z.string()).default([]),
});

const createReservationSchema = z
  .discriminatedUnion("type", [staySchema, eventSchema])
  .refine((v) => v.depositAmount <= Math.max(v.basePrice + v.extraCharges - v.discount, 0), {
    message: "Deposit cannot exceed the total amount.",
    path: ["depositAmount"],
  })
  .refine((v) => (v.type === "EVENT" ? v.eventEnd > v.eventStart : true), {
    message: "Event end time must be after start time.",
    path: ["eventEnd"],
  });

export type CreateReservationInput = z.infer<typeof createReservationSchema>;

async function findOrCreateGuest(input: z.infer<typeof guestSchema>) {
  const phone = input.phone?.trim() || undefined;
  if (phone) {
    const existing = await prisma.guest.findFirst({ where: { phone } });
    if (existing) {
      return prisma.guest.update({
        where: { id: existing.id },
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          email: input.email || existing.email,
          idNumber: input.idNumber || existing.idNumber,
        },
      });
    }
  }
  return prisma.guest.create({
    data: {
      firstName: input.firstName,
      lastName: input.lastName,
      phone,
      email: input.email || undefined,
      idNumber: input.idNumber || undefined,
    },
  });
}

const MAX_CODE_ATTEMPTS = 5;

/** Creates the reservation + optional deposit payment atomically, retrying with a fresh
 * code if a concurrent request already claimed the sequential code we generated. */
async function createReservationWithRetry(
  buildData: (code: string) => Prisma.ReservationCreateInput,
  depositAmount: number,
  paymentMethod: "CASH" | "CARD" | "BANK_TRANSFER" | "OTHER",
  input: CreateReservationInput
) {
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
    const code = await generateReservationCode(prisma, attempt);
    try {
      return await prisma.$transaction(async (tx) => {
        // Lock the resource until the availability check and insert both commit.
        const resourceId = input.type === "STAY" ? input.roomId : input.eventSpaceId;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${resourceId}, 0))`;
        const dates = input.type === "EVENT" ? [...new Set([new Date(input.eventDate).toISOString().slice(0, 10), ...input.tentativeDates])] : [];
        for (const date of dates) {
          if (!await isEventSpaceAvailable(resourceId, new Date(date), input.type === "EVENT" ? input.eventStart : "00:00", input.type === "EVENT" ? input.eventEnd : "23:59", undefined, tx)) {
            throw new Error("One of the proposed dates is unavailable.");
          }
        }
        const available = input.type === "STAY"
          ? await isRoomAvailable(input.roomId, new Date(input.checkIn), new Date(input.checkOut), undefined, tx)
          : await isEventSpaceAvailable(input.eventSpaceId, new Date(input.eventDate), input.eventStart, input.eventEnd, undefined, tx);
        if (!available) throw new Error("The selected resource was just booked. Please choose another time.");
        const reservation = await tx.reservation.create({ data: buildData(code) });
        if (depositAmount > 0) {
          await tx.payment.create({
            data: { reservationId: reservation.id, amount: depositAmount, method: paymentMethod },
          });
        }
        return reservation;
      });
    } catch (err) {
      const isCodeCollision =
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002" &&
        (err.meta?.target as string[] | undefined)?.includes("code");
      if (isCodeCollision && attempt < MAX_CODE_ATTEMPTS - 1) continue;
      throw err;
    }
  }
  throw new Error("Could not generate a unique reservation code.");
}

async function notifyReservationCreated(reservationId: string, reservationCode: string, creatorName: string) {
  try {
    const [settings, activeUsers] = await Promise.all([
      prisma.propertySettings.upsert({
        where: { id: "default" },
        create: { id: "default" },
        update: {},
      }),
      prisma.user.findMany({
        where: { active: true },
        select: { id: true, language: true },
      }),
    ]);

    await prisma.notification.createMany({
      data: activeUsers.map((user) => {
        const isFrench = user.language === "FR";
        return {
          userId: user.id,
          title: isFrench ? "Nouvelle réservation" : "New reservation",
          body: isFrench
            ? `${reservationCode} — Créée par : ${creatorName}`
            : `${reservationCode} — Created by: ${creatorName}`,
          reservationId,
        };
      }),
    });

    if (settings.pushNotificationsEnabled) {
      await Promise.all(
        activeUsers.map((user) => {
          const isFrench = user.language === "FR";
          const title = isFrench ? "Nouvelle réservation" : "New reservation";
          const body = isFrench
            ? `${reservationCode} — Créée par : ${creatorName}`
            : `${reservationCode} — Created by: ${creatorName}`;
          return sendPushToUser(user.id, {
            title,
            body,
            url: `/reservations/${reservationId}`,
            tag: `NEW_RESERVATION-${reservationId}`,
          });
        })
      );
    }
  } catch (err) {
    // Notification delivery must never make an already-created reservation fail.
    console.error(`Failed to notify users about reservation ${reservationId}:`, err);
  }
}

export async function createReservation(raw: CreateReservationInput) {
  const auth = await authorize();
  if (!auth.ok) return auth;
  const dict = getDictionary(auth.user.language);

  let input: CreateReservationInput;
  try {
    input = createReservationSchema.parse(raw);
  } catch {
    return { ok: false as const, error: dict.reservations.invalidReservationDetails };
  }

  const totalAmount = Math.max(input.basePrice + input.extraCharges - input.discount, 0);

  try {
    if (input.type === "STAY") {
      const checkIn = new Date(input.checkIn);
      const checkOut = new Date(input.checkOut);
      if (checkOut <= checkIn) {
        return { ok: false as const, error: dict.reservations.checkOutBeforeCheckIn };
      }
      const room = await prisma.room.findUnique({ where: { id: input.roomId } });
      if (!room) return { ok: false as const, error: dict.reservations.roomNoLongerExists };
      if (room.status === "MAINTENANCE" || room.status === "OUT_OF_SERVICE") {
        return { ok: false as const, error: dict.reservations.roomNotAvailableForBooking };
      }
      const available = await isRoomAvailable(input.roomId, checkIn, checkOut);
      if (!available) {
        return { ok: false as const, error: dict.reservations.roomUnavailable };
      }

      const guest = await findOrCreateGuest(input.guest);

      const reservation = await createReservationWithRetry(
        (code) => ({
          code,
          type: "STAY",
          status: "CONFIRMED",
          guest: { connect: { id: guest.id } },
          room: { connect: { id: input.roomId } },
          createdBy: { connect: { id: auth.user.id } },
          checkIn,
          checkOut,
          adults: input.adults,
          children: input.children,
          source: input.source,
          basePrice: input.basePrice,
          extraCharges: input.extraCharges,
          discount: input.discount,
          totalAmount,
          notes: input.notes || undefined,
        }),
        input.depositAmount,
        input.paymentMethod,
        input
      );

      await logAudit(auth.user.id, "RESERVATION_CREATED", { targetType: "Reservation", targetId: reservation.id, metadata: { code: reservation.code, type: "STAY" } });
      await notifyReservationCreated(reservation.id, reservation.code, auth.user.name);
      revalidatePath("/reservations");
      revalidatePath("/dashboard");
      revalidatePath("/rooms");
      return { ok: true as const, id: reservation.id, code: reservation.code };
    }

    // EVENT
    const eventDate = new Date(input.eventDate);
    const eventSpace = await prisma.eventSpace.findUnique({ where: { id: input.eventSpaceId } });
    if (!eventSpace) return { ok: false as const, error: dict.reservations.eventSpaceNoLongerExists };

    const available = await isEventSpaceAvailable(input.eventSpaceId, eventDate, input.eventStart, input.eventEnd);
    if (!available) {
      return { ok: false as const, error: dict.reservations.eventSpaceUnavailable };
    }

    const guest = await findOrCreateGuest(input.guest);

    const reservation = await createReservationWithRetry(
      (code) => ({
        code,
        type: "EVENT",
        status: "CONFIRMED",
        guest: { connect: { id: guest.id } },
        eventSpace: { connect: { id: input.eventSpaceId } },
        createdBy: { connect: { id: auth.user.id } },
        eventType: input.eventType,
        eventName: input.eventName || undefined,
        eventDate,
        tentativeDates: input.tentativeDates.length ? [...new Set([eventDate.toISOString().slice(0, 10), ...input.tentativeDates])].sort().map((date) => new Date(date)) : [],
        eventStart: input.eventStart,
        eventEnd: input.eventEnd,
        guestCount: input.guestCount,
        services: JSON.stringify(input.services),
        source: input.source,
        basePrice: input.basePrice,
        extraCharges: input.extraCharges,
        discount: input.discount,
        totalAmount,
        notes: input.notes || undefined,
      }),
      input.depositAmount,
      input.paymentMethod,
        input
    );

    await logAudit(auth.user.id, "RESERVATION_CREATED", { targetType: "Reservation", targetId: reservation.id, metadata: { code: reservation.code, type: "EVENT" } });
    await notifyReservationCreated(reservation.id, reservation.code, auth.user.name);
    revalidatePath("/reservations");
    revalidatePath("/dashboard");
    return { ok: true as const, id: reservation.id, code: reservation.code };
  } catch (err) {
    console.error("createReservation failed:", err);
    return { ok: false as const, error: dict.reservations.createFailedGeneric };
  }
}

export async function addPayment(
  reservationId: string,
  amount: number,
  method: "CASH" | "CARD" | "BANK_TRANSFER" | "OTHER",
  note?: string
) {
  const auth = await authorize();
  if (!auth.ok) return auth;
  const dict = getDictionary(auth.user.language);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false as const, error: dict.reservations.amountMustBePositive };
  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${reservationId}, 0))`;
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId }, include: { payments: true } });
      if (!reservation) return { ok: false as const, error: dict.reservations.reservationNotFound };
      if (reservation.status === "CANCELLED" || reservation.status === "NO_SHOW") {
        return { ok: false as const, error: "Payments cannot be added to cancelled or no-show reservations." };
      }
      const paid = reservation.payments.reduce((sum, payment) => sum + payment.amount, 0);
      if (Math.round(amount * 100) > Math.round((reservation.totalAmount - paid) * 100)) {
        return { ok: false as const, error: "Payment cannot exceed the remaining balance." };
      }
      const parsedMethod = z.enum(["CASH", "CARD", "BANK_TRANSFER", "OTHER"]).parse(method);
      await tx.payment.create({ data: { reservationId, amount, method: parsedMethod, note: note || undefined, recordedById: auth.user.id } });
      return { ok: true as const };
    });
    if (!result.ok) return result;
    await logAudit(auth.user.id, "PAYMENT_ADDED", { targetType: "Reservation", targetId: reservationId, metadata: { amount, method } });
    revalidatePath(`/reservations/${reservationId}`);
    revalidatePath("/reservations");
    revalidatePath("/dashboard");
    revalidatePath("/finance");
    return { ok: true as const };
  } catch (err) {
    console.error("addPayment failed:", err);
    return { ok: false as const, error: dict.reservations.addPaymentFailed };
  }
}

export async function updateReservationStatus(
  reservationId: string,
  status: "CONFIRMED" | "PENDING" | "CHECKED_IN" | "CHECKED_OUT" | "CANCELLED" | "NO_SHOW"
) {
  const auth = await authorize();
  if (!auth.ok) return auth;
  const dict = getDictionary(auth.user.language);
  try {
    const parsedStatus = z.enum(["CONFIRMED", "PENDING", "CHECKED_IN", "CHECKED_OUT", "CANCELLED", "NO_SHOW"]).parse(status);
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${reservationId}, 0))`;
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId } });
      if (!reservation) return { ok: false as const, error: dict.reservations.reservationNotFound };
      if (reservation.status === parsedStatus) return { ok: true as const };
      const transitions: Record<string, string[]> = {
        PENDING: ["CONFIRMED", "CHECKED_IN", "CANCELLED", "NO_SHOW"],
        CONFIRMED: ["PENDING", "CHECKED_IN", "CANCELLED", "NO_SHOW"],
        CHECKED_IN: ["CHECKED_OUT", "CANCELLED"],
      };
      if (!transitions[reservation.status]?.includes(parsedStatus) ||
          (reservation.type === "EVENT" && ["CHECKED_IN", "CHECKED_OUT"].includes(parsedStatus))) {
        return { ok: false as const, error: "This reservation status change is not allowed." };
      }
      if (reservation.roomId) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${reservation.roomId}, 0))`;
        const room = await tx.room.findUniqueOrThrow({ where: { id: reservation.roomId } });
        if (parsedStatus === "CHECKED_IN") {
          if (["MAINTENANCE", "OUT_OF_SERVICE", "CLEANING"].includes(room.status)) {
            return { ok: false as const, error: dict.reservations.roomNotAvailableForBooking };
          }
          const occupied = await tx.reservation.findFirst({ where: { roomId: room.id, status: "CHECKED_IN", id: { not: reservationId } } });
          if (occupied) return { ok: false as const, error: dict.reservations.roomUnavailable };
        }
        if (reservation.checkIn && reservation.checkOut && ["CONFIRMED", "PENDING", "CHECKED_IN"].includes(parsedStatus) &&
            !await isRoomAvailable(room.id, reservation.checkIn, reservation.checkOut, reservationId, tx)) {
          return { ok: false as const, error: dict.reservations.roomUnavailable };
        }
        if (parsedStatus === "CHECKED_IN") await tx.room.update({ where: { id: room.id }, data: { status: "OCCUPIED" } });
        if (reservation.status === "CHECKED_IN" && ["CHECKED_OUT", "CANCELLED"].includes(parsedStatus)) {
          await tx.room.update({ where: { id: room.id }, data: { status: "CLEANING" } });
        }
      }
      await tx.reservation.update({ where: { id: reservationId }, data: { status: parsedStatus } });
      return { ok: true as const };
    });
    if (!result.ok) return result;
    await logAudit(auth.user.id, "RESERVATION_STATUS_CHANGED", { targetType: "Reservation", targetId: reservationId, metadata: { status } });
    revalidatePath(`/reservations/${reservationId}`);
    revalidatePath("/reservations");
    revalidatePath("/dashboard");
    revalidatePath("/rooms");
    return { ok: true as const };
  } catch (err) {
    console.error("updateReservationStatus failed:", err);
    return { ok: false as const, error: dict.reservations.updateStatusFailed };
  }
}

export async function updateReservationNotes(reservationId: string, notes: string) {
  const auth = await authorize();
  if (!auth.ok) return auth;
  const dict = getDictionary(auth.user.language);
  try {
    const reservation = await prisma.reservation.findUnique({ where: { id: reservationId } });
    if (!reservation) return { ok: false as const, error: dict.reservations.reservationNotFound };

    await prisma.reservation.update({ where: { id: reservationId }, data: { notes } });
    revalidatePath(`/reservations/${reservationId}`);
    return { ok: true as const };
  } catch (err) {
    console.error("updateReservationNotes failed:", err);
    return { ok: false as const, error: dict.reservations.updateNotesFailed };
  }
}

/** Changes date options without duplicating the booking or its payments.
 * A single date confirms the date; two or more dates keep it provisional. */
export async function setEventDates(reservationId: string, dates: string[]) {
  const auth = await authorize();
  if (!auth.ok) return auth;
  const dict = getDictionary(auth.user.language);
  const parsed = z.array(z.iso.date()).min(1).max(12).safeParse(dates);
  if (!parsed.success) return { ok: false as const, error: dict.provisional.invalidDates };
  const uniqueDates = [...new Set(parsed.data)].sort();
  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${reservationId}, 0))`;
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId } });
      if (!reservation || reservation.type !== "EVENT" || !reservation.eventSpaceId ||
          !["PENDING", "CONFIRMED", "COMPLETED"].includes(reservation.status)) {
        return { ok: false as const, error: dict.provisional.notEditable };
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${reservation.eventSpaceId}, 0))`;
      for (const date of uniqueDates) {
        if (!await isEventSpaceAvailable(reservation.eventSpaceId, new Date(date), reservation.eventStart || "00:00", reservation.eventEnd || "23:59", reservationId, tx)) {
          return { ok: false as const, error: dict.provisional.unavailable };
        }
      }
      await tx.reservation.update({ where: { id: reservationId }, data: {
        eventDate: new Date(uniqueDates[0]),
        tentativeDates: uniqueDates.length > 1 ? uniqueDates.map(date => new Date(date)) : [],
      } });
      return { ok: true as const };
    });
    if (!result.ok) return result;
    await logAudit(auth.user.id, "RESERVATION_DATES_CHANGED", { targetType: "Reservation", targetId: reservationId, metadata: { dates: uniqueDates } });
    for (const path of ["/reservations", `/reservations/${reservationId}`, "/dashboard", "/analytics", "/finance"]) revalidatePath(path);
    return result;
  } catch (error) {
    console.error("setEventDates failed", error);
    return { ok: false as const, error: dict.provisional.saveFailed };
  }
}
