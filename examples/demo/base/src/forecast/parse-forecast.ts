export interface Forecast {
  city: string;
  temperatureC: number;
  summary: string;
}

/** Checks the body of a forecast response, so a changed API fails here and not in the caller. */
export function parseForecast(body: unknown): Forecast {
  const { city, temperatureC, summary } = (body ?? {}) as Record<string, unknown>;
  if (typeof city !== 'string' || typeof temperatureC !== 'number' || typeof summary !== 'string') {
    throw new Error('The forecast response has an unexpected shape');
  }
  return { city, temperatureC, summary };
}
