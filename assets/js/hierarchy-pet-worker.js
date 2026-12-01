import {exactFields, validateAllocation, validatePublicPreparation, validateWireProof} from './hierarchy-pet.js';

const MODULE_PATH = '/assets/hierarchy-lab/budget_crypto.js';

self.addEventListener('message', async ({data}) => {
  let points;
  let source;
  let code = 'failed';
  try {
    if (!exactFields(data, ['public_context', 'binding', 'points']) || !(data.points instanceof Uint32Array)) {
      throw new Error();
    }
    source = data.points;
    validatePublicPreparation(data.public_context, data.binding);
    const width = source.length;
    points = validateAllocation(source, width);
    source.fill(0);

    code = 'unavailable';
    const crypto = await import(MODULE_PATH);
    if (typeof crypto.default !== 'function' || typeof crypto.prove_transport !== 'function') throw new Error();
    await crypto.default();

    code = 'failed';
    const encoded = crypto.prove_transport(data.public_context, data.binding, points);
    points.fill(0);
    // Allow production of a bounded transport envelope before parsing its shape.
    code = 'invalid_proof';
    if (typeof encoded !== 'string' || encoded.length > 1_000_000) throw new Error();
    const proof = validateWireProof(JSON.parse(encoded), width);
    self.postMessage({proof});
  } catch {
    // Errors from WASM, fetch, or JSON parsing may include inputs or paths.
    self.postMessage({code});
  } finally {
    source?.fill(0);
    points?.fill(0);
  }
}, {once: true});
