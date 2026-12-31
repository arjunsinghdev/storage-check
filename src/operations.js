// Works out which S3 operation a recorded request was, and which file it touched.
// An operation we don't know gets a name with a space in it, such as "POST object".

// The part of the address after "?" that turns a plain request into a different operation.
const BUCKET_SETTINGS = {
  accelerate: 'AccelerateConfiguration', acl: 'Acl', analytics: 'AnalyticsConfiguration', cors: 'Cors', encryption: 'Encryption',
  'intelligent-tiering': 'IntelligentTieringConfiguration', inventory: 'InventoryConfiguration', lifecycle: 'LifecycleConfiguration',
  location: 'Location', logging: 'Logging', metrics: 'MetricsConfiguration', notification: 'NotificationConfiguration', 'object-lock': 'ObjectLockConfiguration',
  ownershipControls: 'OwnershipControls', policy: 'Policy', policyStatus: 'PolicyStatus', publicAccessBlock: 'PublicAccessBlock',
  replication: 'Replication', requestPayment: 'RequestPayment', tagging: 'Tagging', versioning: 'Versioning', website: 'Website',
};
const FILE_SETTINGS = { acl: 'Acl', attributes: 'Attributes', 'legal-hold': 'LegalHold', retention: 'Retention', tagging: 'Tagging' };
const VERBS = { GET: 'Get', PUT: 'Put', DELETE: 'Delete' };

// "/bucket/folder/file" and "bucket.localhost" + "/folder/file" both give { bucket, key }.
export function locate({ host, path }) {
  let full = path;
  // Bucket names have at least 3 letters, so "s3.localhost" is a server and not a bucket.
  const [, inHost] = host.match(/^(.{3,})\.localhost(?::\d+)?$/i) ?? [];
  if (inHost) full = `/${inHost.toLowerCase()}${path}`;
  const [, bucket, key = ''] = full.match(/^\/([^/]*)\/?(.*)$/s) ?? [null, '', ''];
  return { bucket: decode(bucket), key: decode(key) };
}

// "x.example.com/a/b" can be file a/b in bucket x, or file b in bucket a. Only the server knows which.
// So requests to such a host are only compared with others to the same host. Plain addresses all count as one.
export function place({ host }) {
  const name = host.replace(/:\d+$/, '').toLowerCase();
  const plain = !name.includes('.') || name.startsWith('[') || /^[\d.]+$/.test(name);
  return plain ? '' : name;
}

export function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function operation(entry) {
  const { method, query, options } = entry;
  const { bucket, key } = locate(entry);
  const has = (name) => query.includes(name);
  const copies = options.includes('x-amz-copy-source');
  const bucketInHost = place(entry) !== ''; // or it may be: then "/name" can be a file or a bucket
  if (!bucket && !bucketInHost) return method === 'GET' ? 'ListBuckets' : `${method} /`;

  const isFile = key || (bucket && bucketInHost && onlyForFiles(entry));
  const settings = isFile ? FILE_SETTINGS : BUCKET_SETTINGS;
  const setting = query.find((name) => Object.hasOwn(settings, name));
  if (setting && VERBS[method]) return `${VERBS[method]}${isFile ? 'Object' : 'Bucket'}${settings[setting]}`;
  if (key && query.some((name) => Object.hasOwn(BUCKET_SETTINGS, name))) return `${method} object`; // the host wasn't a bucket after all

  if (!isFile) {
    if (method === 'GET') {
      if (has('uploads')) return 'ListMultipartUploads';
      if (has('versions')) return 'ListObjectVersions';
      if (has('list-type')) return 'ListObjectsV2';
    }
    if (method === 'POST') return has('delete') ? 'DeleteObjects' : bucket ? 'PostObject' : 'POST /';
    if (bucket && bucketInHost && !key && entry.path !== '/') return `${method} file or bucket`;
    return { GET: bucket ? 'ListObjects' : 'GET /', PUT: 'CreateBucket', HEAD: 'HeadBucket', DELETE: 'DeleteBucket' }[method] ?? `${method} bucket`;
  }
  if (method === 'PUT') {
    if (has('uploadId')) return copies ? 'UploadPartCopy' : 'UploadPart';
    if (has('renameObject')) return 'RenameObject';
    return copies ? 'CopyObject' : 'PutObject';
  }
  if (method === 'POST') {
    if (has('uploads')) return 'CreateMultipartUpload';
    if (has('uploadId')) return 'CompleteMultipartUpload';
    if (has('select')) return 'SelectObjectContent';
  }
  if (method === 'GET') return has('uploadId') ? 'ListParts' : 'GetObject';
  if (method === 'DELETE') return has('uploadId') ? 'AbortMultipartUpload' : 'DeleteObject';
  return method === 'HEAD' ? 'HeadObject' : `${method} object`;
}

// "bucket.example.com/name": things a client only asks of a file, never of a bucket.
function onlyForFiles({ method, query, options, etag, ...entry }) {
  if (query.some((name) => ['uploadId', 'renameObject', 'select'].includes(name))) return true;
  if (query.some((name) => Object.hasOwn(FILE_SETTINGS, name) && !Object.hasOwn(BUCKET_SETTINGS, name))) return true;
  if (query.some((name) => Object.hasOwn(BUCKET_SETTINGS, name))) return false;
  if (method === 'POST') return query.includes('uploads');
  if (method === 'DELETE') return Boolean(entry['if-match']);
  return method === 'PUT' && Boolean(etag || entry['if-match'] || entry['if-none-match'] || options.includes('x-amz-copy-source'));
}
