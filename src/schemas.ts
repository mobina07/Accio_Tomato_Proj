/** JSON schema pieces shared by several routes. Fastify validates with them and /docs renders them. */
export const point = {
  type: "object",
  required: ["lat", "lng"],
  properties: {
    lat: { type: "number", minimum: -85, maximum: 85 }, // Redis GEO rejects latitudes beyond ~85.05
    lng: { type: "number", minimum: -180, maximum: 180 },
  },
} as const;

export const idParam = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string" } },
} as const;

/** Documented response. additionalProperties keeps Fastify from stripping fields. */
export const reply = (description: string, properties: Record<string, unknown> = {}) => ({
  description,
  type: "object",
  properties,
  additionalProperties: true,
});

export const bearer = [{ bearerAuth: [] }];
