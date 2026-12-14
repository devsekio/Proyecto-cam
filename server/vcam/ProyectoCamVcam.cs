using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace ProyectoCamVcam
{
    internal static unsafe class Program
    {
        private const uint PAGE_READWRITE = 0x04;
        private const uint FILE_MAP_ALL_ACCESS = 0x000F001F;
        private const int ERROR_ALREADY_EXISTS = 183;

        private const uint SHARED_QUEUE_STATE_INVALID = 0;
        private const uint SHARED_QUEUE_STATE_STARTING = 1;
        private const uint SHARED_QUEUE_STATE_READY = 2;
        private const uint SHARED_QUEUE_STATE_STOPPING = 3;
        private const uint SHARED_QUEUE_TYPE_VIDEO = 0;
        private const uint FRAME_HEADER_SIZE = 32;

        // Little-endian 4-byte command headers on stdin
        private const uint MAGIC_VCAM = 0x4D414356; // "VCAM" + uint32 len + NV12 bytes
        private const uint MAGIC_VCAS = 0x53414356; // "VCAS" + uint32(0) -> return to standby slate
        private const uint MAGIC_STOP = 0x504F5453; // "STOP" + uint32(0) -> clean stop

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateFileMappingW(
            IntPtr hFile,
            IntPtr lpFileMappingAttributes,
            uint flProtect,
            uint dwMaximumSizeHigh,
            uint dwMaximumSizeLow,
            string lpName);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr OpenFileMappingW(
            uint dwDesiredAccess,
            bool bInheritHandle,
            string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr MapViewOfFile(
            IntPtr hFileMappingObject,
            uint dwDesiredAccess,
            uint dwFileOffsetHigh,
            uint dwFileOffsetLow,
            UIntPtr dwNumberOfBytesToMap);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UnmapViewOfFile(IntPtr lpBaseAddress);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static uint Align32(uint size)
        {
            return (size + 31u) & ~31u;
        }

        private static bool ReadExact(Stream stream, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0)
                {
                    return false;
                }
                offset += read;
            }
            return true;
        }

        private static byte[] BuildStandbyNv12(uint cx, uint cy)
        {
            int w = (int)cx;
            int h = (int)cy;
            int yPlaneSize = w * h;
            int total = yPlaneSize + (yPlaneSize / 2);
            byte[] nv12 = new byte[total];

            // Studio dark background (#0b1020 -> BT.709 limited range Y=23, U=134, V=124)
            for (int i = 0; i < yPlaneSize; i++)
            {
                nv12[i] = 23;
            }
            for (int i = yPlaneSize; i < total; i += 2)
            {
                nv12[i] = 134;
                nv12[i + 1] = 124;
            }

            // Subtle centered camera card silhouette so video apps show a clean dark slate before iPhone connects
            int boxW = Math.Max(160, (w / 5) & ~1);
            int boxH = Math.Max(100, (h / 5) & ~1);
            int x0 = ((w - boxW) / 2) & ~1;
            int y0 = ((h - boxH) / 2) & ~1;
            int x1 = x0 + boxW;
            int y1 = y0 + boxH;

            for (int y = y0; y < y1; y++)
            {
                int rowOff = y * w;
                bool isTopAccent = (y - y0) < 4;
                bool isBorder = (y - y0) < 2 || (y1 - 1 - y) < 2;
                for (int x = x0; x < x1; x++)
                {
                    bool sideBorder = (x - x0) < 2 || (x1 - 1 - x) < 2;
                    if (isTopAccent)
                    {
                        nv12[rowOff + x] = 148; // Cyan accent bar
                    }
                    else if (isBorder || sideBorder)
                    {
                        nv12[rowOff + x] = 48;
                    }
                    else
                    {
                        nv12[rowOff + x] = 31;
                    }
                }
            }

            // Cyan chroma for the top accent bar
            for (int cyRow = y0 / 2; cyRow < (y0 + 4) / 2; cyRow++)
            {
                int uvRow = yPlaneSize + cyRow * w;
                for (int x = x0; x < x1; x += 2)
                {
                    nv12[uvRow + x] = 172;
                    nv12[uvRow + x + 1] = 92;
                }
            }

            // Small centered lens circle inside the card
            int cxMid = w / 2;
            int cyMid = h / 2 + 2;
            int rOuter = Math.Max(14, Math.Min(boxW, boxH) / 5);
            int rInner = Math.Max(10, rOuter - 3);
            int rCore = Math.Max(4, rInner / 2);
            int rOuter2 = rOuter * rOuter;
            int rInner2 = rInner * rInner;
            int rCore2 = rCore * rCore;

            for (int y = cyMid - rOuter; y <= cyMid + rOuter; y++)
            {
                if (y < 0 || y >= h) continue;
                int dy = y - cyMid;
                int rowOff = y * w;
                for (int x = cxMid - rOuter; x <= cxMid + rOuter; x++)
                {
                    if (x < 0 || x >= w) continue;
                    int dx = x - cxMid;
                    int d2 = dx * dx + dy * dy;
                    if (d2 <= rOuter2 && d2 >= rInner2)
                    {
                        nv12[rowOff + x] = 140;
                    }
                    else if (d2 <= rCore2)
                    {
                        nv12[rowOff + x] = 90;
                    }
                }
            }

            return nv12;
        }

        public static int Main(string[] args)
        {
            uint reqCx = 1920;
            uint reqCy = 1080;
            uint reqFps = 30;

            if (args.Length >= 2)
            {
                uint parsedW, parsedH;
                if (uint.TryParse(args[0], out parsedW) && parsedW >= 320 && parsedW <= 3840)
                {
                    reqCx = parsedW & ~3u;
                }
                if (uint.TryParse(args[1], out parsedH) && parsedH >= 240 && parsedH <= 2160)
                {
                    reqCy = parsedH & ~1u;
                }
            }
            if (args.Length >= 3)
            {
                uint parsedFps;
                if (uint.TryParse(args[2], out parsedFps) && parsedFps >= 15 && parsedFps <= 60)
                {
                    reqFps = parsedFps;
                }
            }

            uint cx = reqCx;
            uint cy = reqCy;
            ulong interval = 10000000UL / reqFps;
            uint frameSize = cx * cy * 3u / 2u;
            uint offset0 = Align32(80u); // sizeof(queue_header) == 80 -> 96
            uint slotSize = Align32(FRAME_HEADER_SIZE + frameSize);
            uint offset1 = offset0 + slotSize;
            uint offset2 = offset1 + slotSize;
            uint totalSize = offset2 + slotSize;

            // Reserve at least 1080p capacity on creation so switching 720p -> 1080p never fails on size
            uint min1080Slot = Align32(FRAME_HEADER_SIZE + (1920u * 1080u * 3u / 2u));
            uint mappingAllocSize = Math.Max(totalSize, offset0 + min1080Slot * 3u);

            bool alreadyExisted = false;
            IntPtr hMap = CreateFileMappingW(
                new IntPtr(-1),
                IntPtr.Zero,
                PAGE_READWRITE,
                0,
                mappingAllocSize,
                "OBSVirtualCamVideo");

            if (hMap != IntPtr.Zero)
            {
                alreadyExisted = (Marshal.GetLastWin32Error() == ERROR_ALREADY_EXISTS);
            }
            else
            {
                // Fallback if an external process created a smaller existing mapping that is still held open
                int createErr = Marshal.GetLastWin32Error();
                hMap = OpenFileMappingW(FILE_MAP_ALL_ACCESS, false, "OBSVirtualCamVideo");
                if (hMap == IntPtr.Zero)
                {
                    Console.Error.WriteLine("ERR:CREATE_MAPPING_FAILED:" + createErr);
                    return 2;
                }
                alreadyExisted = true;
            }

            IntPtr mapPtr = MapViewOfFile(
                hMap,
                FILE_MAP_ALL_ACCESS,
                0,
                0,
                alreadyExisted ? UIntPtr.Zero : new UIntPtr(mappingAllocSize));

            if (mapPtr == IntPtr.Zero)
            {
                Console.Error.WriteLine("ERR:MAP_VIEW_FAILED:" + Marshal.GetLastWin32Error());
                CloseHandle(hMap);
                return 3;
            }

            byte* basePtr = (byte*)mapPtr.ToPointer();

            try
            {
                if (alreadyExisted)
                {
                    uint existingState = *(uint*)(basePtr + 8);
                    if (existingState == SHARED_QUEUE_STATE_READY || existingState == SHARED_QUEUE_STATE_STARTING)
                    {
                        // Check if another active writer (such as OBS Studio itself) is currently pushing frames
                        uint w0 = *(uint*)(basePtr + 0);
                        Thread.Sleep(140);
                        uint w1 = *(uint*)(basePtr + 0);
                        if (w1 != w0)
                        {
                            Console.Error.WriteLine("ERR:OBS_ACTIVE");
                            return 10;
                        }
                    }

                    // Otherwise an app (Discord/Zoom/Meet) kept the mapping handle open while stopped: adopt its dimensions seamlessly!
                    uint existingCx = *(uint*)(basePtr + 28);
                    uint existingCy = *(uint*)(basePtr + 32);
                    uint exOff0 = *(uint*)(basePtr + 12);
                    uint exOff1 = *(uint*)(basePtr + 16);
                    uint exOff2 = *(uint*)(basePtr + 20);
                    if (existingCx >= 320 && existingCx <= 3840 &&
                        existingCy >= 240 && existingCy <= 2160 &&
                        exOff0 >= 80 && exOff1 > exOff0 && exOff2 > exOff1)
                    {
                        cx = existingCx;
                        cy = existingCy;
                        frameSize = cx * cy * 3u / 2u;
                        offset0 = exOff0;
                        offset1 = exOff1;
                        offset2 = exOff2;
                    }
                    else
                    {
                        *(uint*)(basePtr + 12) = offset0;
                        *(uint*)(basePtr + 16) = offset1;
                        *(uint*)(basePtr + 20) = offset2;
                        *(uint*)(basePtr + 24) = SHARED_QUEUE_TYPE_VIDEO;
                        *(uint*)(basePtr + 28) = cx;
                        *(uint*)(basePtr + 32) = cy;
                    }
                    *(ulong*)(basePtr + 40) = interval;
                }
                else
                {
                    for (int i = 0; i < 96; i++)
                    {
                        basePtr[i] = 0;
                    }
                    *(uint*)(basePtr + 0) = 0;
                    *(uint*)(basePtr + 4) = 0;
                    *(uint*)(basePtr + 8) = SHARED_QUEUE_STATE_STARTING;
                    *(uint*)(basePtr + 12) = offset0;
                    *(uint*)(basePtr + 16) = offset1;
                    *(uint*)(basePtr + 20) = offset2;
                    *(uint*)(basePtr + 24) = SHARED_QUEUE_TYPE_VIDEO;
                    *(uint*)(basePtr + 28) = cx;
                    *(uint*)(basePtr + 32) = cy;
                    *(ulong*)(basePtr + 40) = interval;
                }

                uint[] offsets = new uint[] { offset0, offset1, offset2 };
                byte[] standbyFrame = BuildStandbyNv12(cx, cy);
                byte[] activeFrame = new byte[frameSize];
                Buffer.BlockCopy(standbyFrame, 0, activeFrame, 0, (int)frameSize);

                object frameLock = new object();
                long lastLiveTick = 0;
                uint writeCounter = *(uint*)(basePtr + 0);
                Stopwatch clock = Stopwatch.StartNew();
                bool running = true;

                Action<byte[]> pushFrameToQueue = (byte[] src) =>
                {
                    writeCounter++;
                    uint idx = writeCounter % 3u;
                    *(uint*)(basePtr + 0) = writeCounter;

                    byte* slot = basePtr + offsets[idx];
                    ulong tsNs = (ulong)(clock.Elapsed.TotalSeconds * 1000000000.0);
                    *(ulong*)slot = tsNs;

                    Marshal.Copy(src, 0, new IntPtr(slot + FRAME_HEADER_SIZE), (int)frameSize);
                    Thread.MemoryBarrier();

                    *(uint*)(basePtr + 4) = writeCounter;
                    *(uint*)(basePtr + 8) = SHARED_QUEUE_STATE_READY;
                };

                // Publish initial clean dark studio standby frame immediately
                lock (frameLock)
                {
                    pushFrameToQueue(activeFrame);
                }

                // Keepalive pacing thread so Discord / Zoom / Google Meet never freeze when waiting for iPhone
                int keepaliveSleepMs = Math.Max(16, (int)(1000u / Math.Min(30u, reqFps)));
                Thread keepaliveThread = new Thread(() =>
                {
                    while (running)
                    {
                        Thread.Sleep(keepaliveSleepMs);
                        if (!running) break;
                        long elapsedSinceLiveMs = (Stopwatch.GetTimestamp() - Interlocked.Read(ref lastLiveTick)) * 1000L / Stopwatch.Frequency;
                        if (Interlocked.Read(ref lastLiveTick) == 0 || elapsedSinceLiveMs >= 95)
                        {
                            lock (frameLock)
                            {
                                if (!running) break;
                                pushFrameToQueue(activeFrame);
                            }
                        }
                    }
                });
                keepaliveThread.IsBackground = true;
                keepaliveThread.Start();

                Stream stdin = Console.OpenStandardInput();
                Stream stdout = Console.OpenStandardOutput();

                byte[] readyMsg = System.Text.Encoding.ASCII.GetBytes(
                    string.Format("READY:{0}x{1}:{2}\n", cx, cy, reqFps));
                stdout.Write(readyMsg, 0, readyMsg.Length);
                stdout.Flush();

                byte[] headerBuf = new byte[8];
                byte[] recvBuf = new byte[frameSize];
                byte[] ackByte = new byte[] { (byte)'K', (byte)'\n' };

                while (running && ReadExact(stdin, headerBuf, 8))
                {
                    uint magic = BitConverter.ToUInt32(headerBuf, 0);
                    uint payloadLen = BitConverter.ToUInt32(headerBuf, 4);

                    if (magic == MAGIC_STOP)
                    {
                        break;
                    }

                    if (magic == MAGIC_VCAS)
                    {
                        if (payloadLen > 0)
                        {
                            byte[] discard = new byte[payloadLen];
                            if (!ReadExact(stdin, discard, (int)payloadLen)) break;
                        }
                        lock (frameLock)
                        {
                            Buffer.BlockCopy(standbyFrame, 0, activeFrame, 0, (int)frameSize);
                            Interlocked.Exchange(ref lastLiveTick, 0);
                            pushFrameToQueue(activeFrame);
                        }
                        continue;
                    }

                    if (magic == MAGIC_VCAM)
                    {
                        if (payloadLen == frameSize)
                        {
                            if (!ReadExact(stdin, recvBuf, (int)frameSize))
                            {
                                break;
                            }
                            lock (frameLock)
                            {
                                Buffer.BlockCopy(recvBuf, 0, activeFrame, 0, (int)frameSize);
                                Interlocked.Exchange(ref lastLiveTick, Stopwatch.GetTimestamp());
                                pushFrameToQueue(activeFrame);
                            }
                            stdout.Write(ackByte, 0, ackByte.Length);
                            stdout.Flush();
                        }
                        else
                        {
                            // Drain mismatched frame size safely (e.g. during resolution transition) and notify actual size
                            int remaining = (int)payloadLen;
                            byte[] drain = new byte[Math.Min(65536, Math.Max(1, remaining))];
                            bool ok = true;
                            while (remaining > 0)
                            {
                                int chunk = Math.Min(drain.Length, remaining);
                                if (!ReadExact(stdin, drain, chunk))
                                {
                                    ok = false;
                                    break;
                                }
                                remaining -= chunk;
                            }
                            if (!ok) break;
                            byte[] sizeMsg = System.Text.Encoding.ASCII.GetBytes(
                                string.Format("SIZE:{0}x{1}\n", cx, cy));
                            stdout.Write(sizeMsg, 0, sizeMsg.Length);
                            stdout.Flush();
                        }
                        continue;
                    }

                    // Unknown magic -> break cleanly to avoid desynchronization
                    break;
                }

                running = false;
                keepaliveThread.Join(200);

                *(uint*)(basePtr + 8) = SHARED_QUEUE_STATE_STOPPING;
                Thread.MemoryBarrier();
                return 0;
            }
            finally
            {
                UnmapViewOfFile(mapPtr);
                CloseHandle(hMap);
            }
        }
    }
}
