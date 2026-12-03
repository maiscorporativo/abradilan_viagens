"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireWriter } from "@/lib/auth";
import { protocolOf } from "@/lib/briefing";
import { defaultPin, onlyDigits, randomToken, slugify } from "@/lib/utils";

/**
 * Cria a viagem a partir de um pedido fechado, copiando os passageiros.
 * Voo e localizador continuam sendo informados pela equipe na viagem.
 */
export async function createTripFromRequest(
  requestId: string
): Promise<{ tripId?: string; error?: string }> {
  const session = await requireWriter();

  const result = await db.$transaction(
    async (tx): Promise<{ tripId?: string; error?: string }> => {
      // Releitura dentro da transação: dois cliques não criam duas viagens.
      const r = await tx.travelRequest.findUnique({
        where: { id: requestId },
        include: { passengers: { orderBy: { sortOrder: "asc" } } },
      });
      if (!r) return { error: "Solicitação não encontrada." };
      if (r.status !== "FECHADO") {
        return { error: "A viagem só pode ser criada depois que o pedido estiver fechado." };
      }
      if (r.tripId && (await tx.trip.findUnique({ where: { id: r.tripId } }))) {
        return { tripId: r.tripId };
      }

      const client = r.companyName || r.requesterName || "Associado";
      const name = [r.destination || "Viagem", client].join(" — ");
      const trip = await tx.trip.create({
        data: {
          name,
          clientName: client,
          slug: `${slugify(name) || "viagem"}-${randomToken(6).toLowerCase()}`,
          destination: r.destination,
          startDate: r.departDate,
          endDate: r.returnDate,
          description: `Criada a partir do pedido #${protocolOf(r.id)}.`,
          formToken: randomToken(),
        },
      });

      // Só um pedido ainda sem essa viagem pode recebê-la; senão desfaz tudo.
      const claimed = await tx.travelRequest.updateMany({
        where: { id: r.id, tripId: r.tripId },
        data: { tripId: trip.id },
      });
      if (claimed.count !== 1) throw new Error("Pedido alterado ao mesmo tempo.");

      // Titulares primeiro: os acompanhantes apontam para o primeiro deles.
      let holderId: string | null = null;
      const ordered = [...r.passengers].sort(
        (a, b) => Number(a.type === "ACOMPANHANTE") - Number(b.type === "ACOMPANHANTE")
      );
      for (const p of ordered) {
        const cpf = onlyDigits(p.cpf || (p.docType === "CPF" ? p.docNumber : ""));
        const companion: boolean = p.type === "ACOMPANHANTE" && holderId !== null;
        const created: { id: string } = await tx.passenger.create({
          data: {
            tripId: trip.id,
            type: companion ? "ACOMPANHANTE" : "TITULAR",
            titularId: companion ? holderId : null,
            name: p.name,
            email: p.email,
            phone: p.phone,
            cpf,
            birthDate: p.birthDate,
            passportNumber: p.docType === "PASSAPORTE" ? p.docNumber : "",
            passportExpiry: p.docType === "PASSAPORTE" ? p.docExpiry : null,
            rg: p.docType === "RG" ? p.docNumber : "",
            rsvpStatus: "CONFIRMADO",
            pin: defaultPin(cpf),
            notes: [
              p.docType === "OUTRO" && p.docNumber && `Documento: ${p.docNumber}`,
              p.nationality && `Nacionalidade: ${p.nationality}`,
              p.loyalty && `Fidelidade: ${p.loyalty}`,
              p.notes,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        });
        if (!companion && holderId === null) holderId = created.id;
      }

      // Agente com acesso restrito precisa enxergar a viagem que criou.
      if (session.role !== "MASTER") {
        await tx.userTripAccess.create({
          data: { userId: session.userId, tripId: trip.id },
        });
      }
      await tx.activityLog.create({
        data: {
          tripId: trip.id,
          userId: session.userId,
          actorName: session.name,
          actorType: "STAFF",
          action: "trip.create_from_request",
          details: `Pedido #${protocolOf(r.id)}`,
        },
      });
      return { tripId: trip.id };
    }
  );

  revalidatePath("/admin/solicitacoes");
  revalidatePath("/admin");
  return result;
}
