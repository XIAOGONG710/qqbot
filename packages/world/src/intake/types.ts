/** 取数适配器的统一形状：能给出观测就给，给不出就 null，不许编。 */
import type { Ms, WeatherObs } from '../domain/types.ts';

export interface WeatherSource {
  name: string;
  fetch(at: Ms): Promise<WeatherObs | null>;
}

/** 固定观测：本地调试和测试用，永远返回同一份数据 */
export function staticWeather(obs: WeatherObs | null): WeatherSource {
  return {
    name: 'static',
    fetch: async () => obs,
  };
}
