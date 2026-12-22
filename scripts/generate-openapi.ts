import { relative } from 'node:path';

import { writeAdminOpenApiArtifacts } from '../src/http/admin/openapi.ts';

/**
 * `npm run openapi`: build the shared application, call `app.swagger()` and
 * write the committed OpenAPI document and generated Markdown reference.
 */
const written = await writeAdminOpenApiArtifacts(new URL('../', import.meta.url));
console.log(
  `Wrote ${relative(process.cwd(), written.openapiPath)} and ` +
    `${relative(process.cwd(), written.referencePath)}`,
);
