import { handleEvents } from "./events";
import { handleNewsletter } from "./newsletter";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (path === "/api/events" || path === "/calendar.ics") {
      return handleEvents(request, env, path);
    }
    if (path === "/api/newsletter" || path === "/api/newsletter/confirm") {
      return handleNewsletter(request, env, path);
    }
    return Response.json({ success: false, message: "Not found." }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
} satisfies ExportedHandler<Env>;
