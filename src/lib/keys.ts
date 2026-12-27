/**
 * Big Dipper's signing keys, pinned here in the site's own code (current first). The checker at /check uses these,
 * not whatever the service says, so a statement checks out there only if one of these keys signed it.
 * Change this list only by the key policy on /keys, and say so in the commit.
 */
import type { IssuerKey } from '../../service/src/checker';

export const BD_ISSUER = 'https://big-dipper-service.onrender.com';
export const BD_KEYS: IssuerKey[] = [
  { id: 'ldn_2yuyvd556vo2nyjwcunqkrsn2h', publicKey: 'MCowBQYDK2VwAyEAz9zPiO+H6Cuwdq+LaI9FHK5Td/QiRB7Hm53s3xiqLvk=', from: null },
];
