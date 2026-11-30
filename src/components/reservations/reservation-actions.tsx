"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { LogIn, LogOut, Ban, Wallet, Printer, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AddPaymentDialog } from "@/components/reservations/add-payment-dialog";
import { updateReservationStatus } from "@/app/(app)/reservations/actions";
import { useI18n } from "@/lib/i18n/provider";
import type { ReservationStatus } from "@prisma/client";

type EditableReservationStatus =
  | "CONFIRMED"
  | "PENDING"
  | "CHECKED_IN"
  | "CHECKED_OUT"
  | "CANCELLED"
  | "NO_SHOW";

export function ReservationActions({
  reservationId,
  type,
  status,
  remainingAmount,
}: {
  reservationId: string;
  type: "STAY" | "EVENT";
  status: ReservationStatus;
  remainingAmount: number;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const [pending, startTransition] = useTransition();
  const [paymentOpen, setPaymentOpen] = useState(false);

  function setStatus(next: EditableReservationStatus, confirmMsg?: string) {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    startTransition(async () => {
      const result = await updateReservationStatus(reservationId, next);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(t("reservations.reservationUpdated"));
      router.refresh();
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="accent" disabled={remainingAmount <= 0 || status === "CANCELLED" || status === "NO_SHOW"} onClick={() => setPaymentOpen(true)}>
        <Wallet className="h-4 w-4" /> {t("reservations.addPayment")}
      </Button>

      {(type === "STAY" && (status === "CONFIRMED" || status === "PENDING")) && (
        <Button variant="outline" onClick={() => setStatus("CHECKED_IN")} disabled={pending}>
          <LogIn className="h-4 w-4" /> {t("reservations.checkInAction")}
        </Button>
      )}
      {status === "CHECKED_IN" && (
        <Button variant="outline" onClick={() => setStatus("CHECKED_OUT")} disabled={pending}>
          <LogOut className="h-4 w-4" /> {t("reservations.checkOutAction")}
        </Button>
      )}
      {status !== "CANCELLED" && status !== "CHECKED_OUT" && status !== "COMPLETED" && status !== "NO_SHOW" && (
        <Button
          variant="destructive"
          onClick={() => setStatus("CANCELLED", t("reservations.cancelConfirmDesc"))}
          disabled={pending}
        >
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Ban className="h-4 w-4" />} {t("reservations.cancel")}
        </Button>
      )}
      <Button variant="ghost" onClick={() => window.print()}>
        <Printer className="h-4 w-4" /> {t("reservations.print")}
      </Button>

      <AddPaymentDialog
        open={paymentOpen}
        onOpenChange={setPaymentOpen}
        reservationId={reservationId}
        remainingAmount={remainingAmount}
      />
    </div>
  );
}
