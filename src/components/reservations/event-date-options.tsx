"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { setEventDates } from "@/app/(app)/reservations/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n/provider";

export function EventDateOptions({ reservationId, initialDates }: { reservationId: string; initialDates: string[] }) {
  const [dates, setDates] = useState(initialDates);
  const [pending, startTransition] = useTransition();
  const { t } = useI18n();
  const router = useRouter();
  function save(values: string[]) {
    startTransition(async () => {
      const result = await setEventDates(reservationId, values);
      if (!result.ok) { toast.error(result.error); return; }
      toast.success(t("reservations.reservationUpdated"));
      setDates(values);
      router.refresh();
    });
  }
  return (
    <section className="rounded-lg border border-border bg-surface p-5 space-y-3" aria-label={t("provisional.title")}>
      <h2 className="font-display text-lg">{t("provisional.title")}</h2>
      <p className="text-sm text-text-secondary">{t("provisional.description")}</p>
      {dates.map((date, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          <Input className="max-w-48" type="date" aria-label={`${t("reservations.date")} ${index + 1}`} value={date} disabled={pending} onChange={e => setDates(dates.map((value, i) => i === index ? e.target.value : value))} />
          <Button variant="outline" disabled={pending || !date} onClick={() => save([date])}>{t("provisional.confirm")}</Button>
          {dates.length > 1 && <Button variant="ghost" disabled={pending} onClick={() => setDates(dates.filter((_, i) => i !== index))}>{t("common.remove")}</Button>}
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={pending || dates.length >= 12} onClick={() => setDates([...dates, ""])}>{t("provisional.add")}</Button>
        <Button disabled={pending || !dates.length || dates.some(date => !date)} onClick={() => save(dates)}>{t("provisional.save")}</Button>
      </div>
    </section>
  );
}
