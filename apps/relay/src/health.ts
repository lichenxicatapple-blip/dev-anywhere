import { Router } from "express";
import {
  PROXY_UPGRADE_BOOTSTRAP_VERSION,
  RELAY_CONTROL_PROTOCOL_VERSION,
} from "@dev-anywhere/shared";
import type { RelayRegistry } from "./registry.js";
import { RELAY_VERSION } from "./version.js";

import type { DeviceAdmission } from "./identity/admission.js";

export function healthRouter(registry: RelayRegistry, auth: DeviceAdmission): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      status: "ok",
      version: RELAY_VERSION,
      controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      uptime: process.uptime(),
      networkId: auth.store.networkId,
      auth: {
        deviceAuthEnabled: true,
        deviceAuthRequired: auth.required,
        clientTokenRequired: auth.required,
        hasEnrolledDevices: auth.store.hasEnrolledDevices,
      },
    });
  });

  router.get("/api/proxy-upgrade-bootstrap", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ticket = req.get("x-proxy-ticket");
    if (ticket ? !auth.takeTicket(ticket) : auth.required) {
      res.status(401).json({ error: "proxy_ticket_required" });
      return;
    }
    res.json({
      bootstrapVersion: PROXY_UPGRADE_BOOTSTRAP_VERSION,
      relayVersion: RELAY_VERSION,
      controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
    });
  });

  router.get("/status", (_req, res) => {
    res.json({
      version: RELAY_VERSION,
      proxyCount: registry.listProxies().length,
      clientCount: registry.countClients(),
      uptime: process.uptime(),
    });
  });

  // 连接总览：proxy/client 计数、绑定关系
  router.use(["/api/status", "/api/proxies", "/api/clients"], (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (auth.required && !auth.client(req)) {
      res.status(401).json({ error: "device_session_required" });
      return;
    }
    next();
  });

  router.get("/api/status", (req, res) => {
    res.json({
      version: RELAY_VERSION,
      proxyCount: registry.listProxies().length,
      clientCount: registry.countClients(),
      uptime: process.uptime(),
      bindings: registry.getClientDetails(),
    });
  });

  // 逐 proxy 详情：id、名称、在线状态、会话列表、离线时间
  router.get("/api/proxies", (req, res) => {
    const proxyIds = registry.listProxies();
    const details = proxyIds
      .map((id) => registry.getProxyDetail(id))
      .filter((d) => d !== undefined);
    res.json(details);
  });

  // 逐客户端详情：clientId、绑定的 proxyId、在线状态
  router.get("/api/clients", (req, res) => {
    res.json(registry.getClientDetails());
  });

  return router;
}
