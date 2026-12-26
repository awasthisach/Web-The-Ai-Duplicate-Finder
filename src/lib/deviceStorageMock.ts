import { DeviceStorageFile, StorageDeviceStats } from '../types';

export const INITIAL_PHONE_STATS: StorageDeviceStats = {
  deviceName: 'Internal Storage',
  totalBytes: 128 * 1024 * 1024 * 1024,
  usedBytes: 84 * 1024 * 1024 * 1024,
  freeBytes: 44 * 1024 * 1024 * 1024,
  fileCount: 4210,
};

export const INITIAL_SD_STATS: StorageDeviceStats = {
  deviceName: 'MicroSD Card (SanDisk Ultra)',
  totalBytes: 256 * 1024 * 1024 * 1024,
  usedBytes: 142 * 1024 * 1024 * 1024,
  freeBytes: 114 * 1024 * 1024 * 1024,
  fileCount: 8940,
};

export const MOCK_DEVICE_FILES: DeviceStorageFile[] = [
  {
    id: 'dev-1',
    name: '4K_Drone_Footage_Mountain_Hike.mp4',
    mimeType: 'video/mp4',
    size: 2840000000,
    lastModified: new Date(Date.now() - 1000 * 60 * 60 * 24 * 3).toISOString(),
    category: 'video',
    source: 'sd_card',
    path: '/storage/sdcard0/DCIM/Drone/4K_Drone_Footage_Mountain_Hike.mp4',
    isLargeFile: true,
  },
  {
    id: 'dev-2',
    name: 'WhatsApp_Temp_Media_Cache.tmp',
    mimeType: 'application/octet-stream',
    size: 340000000,
    lastModified: new Date(Date.now() - 1000 * 60 * 60 * 4).toISOString(),
    category: 'archive',
    source: 'phone_internal',
    path: '/storage/emulated/0/Android/data/com.whatsapp/cache/WhatsApp_Temp_Media_Cache.tmp',
    isCacheOrJunk: true,
    isLargeFile: true,
  },
  {
    id: 'dev-3',
    name: 'Architecture_System_Design.pdf',
    mimeType: 'application/pdf',
    size: 14200000,
    lastModified: new Date(Date.now() - 1000 * 60 * 60 * 48).toISOString(),
    category: 'document',
    source: 'phone_internal',
    path: '/storage/emulated/0/Download/Architecture_System_Design.pdf',
    isLargeFile: false,
  },
  {
    id: 'dev-4',
    name: 'Camera_RAW_Photo_Sunset_001.dng',
    mimeType: 'image/x-adobe-dng',
    size: 68000000,
    lastModified: new Date(Date.now() - 1000 * 60 * 60 * 72).toISOString(),
    category: 'image',
    source: 'sd_card',
    path: '/storage/sdcard0/DCIM/Camera/Camera_RAW_Photo_Sunset_001.dng',
    isLargeFile: true,
    isDuplicate: true,
  },
];
