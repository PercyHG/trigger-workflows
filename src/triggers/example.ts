import { task, wait } from "@trigger.dev/sdk/v3";

// Tarea simple: enviar un email de bienvenida
export const welcomeEmailTask = task({
  id: "welcome-email",
  run: async (payload: { userId: string; email: string; name: string }) => {
    console.log(`Enviando email de bienvenida a ${payload.name} (${payload.email})`);

    // Simula el envío de un email
    await sendEmail({
      to: payload.email,
      subject: `¡Bienvenido, ${payload.name}!`,
      body: `Hola ${payload.name}, tu cuenta con ID ${payload.userId} ha sido creada.`,
    });

    return { success: true, sentAt: new Date().toISOString() };
  },
});

// Tarea con pasos y esperas
export const onboardingFlowTask = task({
  id: "onboarding-flow",
  run: async (payload: { userId: string; email: string; name: string }) => {
    // Paso 1: Email de bienvenida
    const emailResult = await welcomeEmailTask.triggerAndWait({
      userId: payload.userId,
      email: payload.email,
      name: payload.name,
    });

    if (!emailResult.ok) {
      throw new Error("Falló el envío del email de bienvenida");
    }

    // Paso 2: Esperar 24 horas antes del email de seguimiento
    await wait.for({ hours: 24 });

    // Paso 3: Email de seguimiento
    console.log(`Enviando email de seguimiento a ${payload.email}`);
    await sendEmail({
      to: payload.email,
      subject: "¿Cómo va todo?",
      body: `Hola ${payload.name}, ¿ya exploraste todas las funcionalidades?`,
    });

    return {
      userId: payload.userId,
      onboardingComplete: true,
      completedAt: new Date().toISOString(),
    };
  },
});

// Función auxiliar simulada
async function sendEmail(params: { to: string; subject: string; body: string }) {
  // Aquí conectarías con tu proveedor de email (Resend, SendGrid, etc.)
  console.log(`[EMAIL] Para: ${params.to} | Asunto: ${params.subject}`);
}
