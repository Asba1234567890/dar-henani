import { authorize } from "@/lib/auth/guards";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { utcDayRange } from "@/lib/reservations";

export async function GET(req: NextRequest) {
  const auth = await authorize();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: 401 });
  const { searchParams } = new URL(req.url);
  const date = searchParams.get("date");
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (!date) return NextResponse.json({ error: "date is required" }, { status: 400 });

  const eventDate = new Date(date);
  if (Number.isNaN(eventDate.getTime())) {
    return NextResponse.json({ error: "Invalid date." }, { status: 400 });
  }

  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!start || !end || !timePattern.test(start) || !timePattern.test(end) || end <= start) {
    return NextResponse.json({ error: "A valid start and end time are required." }, { status: 400 });
  }

  const spaces = await prisma.eventSpace.findMany({ orderBy: { name: "asc" } });
  const { start: dayStart, end: dayEnd } = utcDayRange(eventDate);

  const bookings = await prisma.reservation.findMany({
    where: {
      type: "EVENT",
      status: { in: ["CONFIRMED", "PENDING", "COMPLETED"] },
      eventDate: { gte: dayStart, lt: dayEnd },
    },
    select: { eventSpaceId: true, eventStart: true, eventEnd: true },
  });

  const result = spaces.map((space) => {
    const clashes = bookings.some(
      (b) =>
        b.eventSpaceId === space.id &&
        start &&
        end &&
        b.eventStart! < end &&
        b.eventEnd! > start
    );
    return { ...space, isAvailable: !clashes };
  });

  return NextResponse.json({ spaces: result });
}
