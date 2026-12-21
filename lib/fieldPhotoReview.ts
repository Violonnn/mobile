import { File } from 'expo-file-system';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { CapturedMedia } from './reportMedia';

export type FieldPhotoReview = { display: string; thumbnail: string };

export async function readFieldPhotoReview(media: CapturedMedia): Promise<FieldPhotoReview> {
  if (!media.displayLocalUri || !media.thumbnailLocalUri) throw new Error('Photo preview unavailable');
  const display = await new File(media.displayLocalUri).bytes();
  const thumbnail = await new File(media.thumbnailLocalUri).bytes();
  return { display: bytesToHex(sha256(display)), thumbnail: bytesToHex(sha256(thumbnail)) };
}
