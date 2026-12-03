import http from 'k6/http';
import { check, sleep } from 'k6';

const base = __ENV.BASE_URL;
if (base !== 'http://gateway:8080' && base !== 'http://app-a:5000' && base !== 'http://app-b:5000') {
  throw new Error('Load test accepts only isolated Compose services');
}

export const options = {
  vus: Number(__ENV.VUS || 5),
  duration: __ENV.DURATION || '30s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<1000']
  }
};

export default function () {
  const health = http.get(`${base}/health`, { tags: { endpoint: 'health' } });
  const availability = http.get(`${base}/api/v1/availability?labId=L106`, { tags: { endpoint: 'availability' } });
  check(health, { 'health 200': r => r.status === 200 });
  check(availability, { 'availability 200': r => r.status === 200 });
  sleep(1);
}
