import { brandMediaFeature } from './brand-media/feature';
import { queryFeature, scienceFeature } from './contributions';
import { employeePluginFeature } from './employee-plugins';
import type { createWorkbenchFeatureHost, WorkbenchFeature } from './scope';
import { teamFeature } from './team';

const features = {
  queries: queryFeature,
  employeePlugins: employeePluginFeature,
  brandMedia: brandMediaFeature,
  team: teamFeature,
  science: scienceFeature,
} as const;

type Ports<K extends keyof typeof features> =
  (typeof features)[K] extends WorkbenchFeature<infer P> ? P : never;

/** Entries are selected at compile time. Mounting a native slot by itself
 * neither opens a domain connection nor schedules a read. */
export function mountWorkbenchFeatures(
  host: ReturnType<typeof createWorkbenchFeatureHost>,
  ports: {
    queries: Ports<'queries'>;
    employeePlugins: Ports<'employeePlugins'>;
    brandMedia?: Ports<'brandMedia'>;
    team: Ports<'team'>;
    science?: Ports<'science'>;
  },
) {
  host.mount(features.employeePlugins, ports.employeePlugins);
  if (ports.brandMedia) host.mount(features.brandMedia, ports.brandMedia);
  host.mount(features.team, ports.team);
  host.mount(features.queries, ports.queries);
  if (ports.science) host.mount(features.science, ports.science);
}
