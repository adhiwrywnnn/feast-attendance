/** Private R2 operations for the Worker FILES binding. */

export function hasFilesBucket(env) {
  return typeof env?.FILES?.put === 'function'
    && typeof env.FILES.get === 'function'
    && typeof env.FILES.getBucketName === 'function';
}

export function filesBucketName(env) {
  return hasFilesBucket(env) ? String(env.FILES.getBucketName() || '') : '';
}

export function putFileObject(env, key, bytes, contentType) {
  return env.FILES.put(key, bytes, { httpMetadata: { contentType } });
}

export function getFileObject(env, key) {
  return env.FILES.get(key);
}

export async function deleteFileObject(env, key) {
  if (typeof env?.FILES?.delete === 'function') await env.FILES.delete(key);
}
