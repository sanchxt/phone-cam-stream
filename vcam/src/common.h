#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX

#include <windows.h>
#include <initguid.h>
#include <propvarutil.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfvirtualcamera.h>
#include <mferror.h>
#include <ks.h>
#include <ksproxy.h>
#include <ksmedia.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

// {7B2E0F4C-93A1-4D6E-B8C5-2F1A6D9E4C37}
DEFINE_GUID(CLSID_PhoneCamSource, 0x7b2e0f4c, 0x93a1, 0x4d6e, 0xb8, 0xc5, 0x2f, 0x1a, 0x6d, 0x9e, 0x4c, 0x37);

#define PCS_CLSID_STRING L"{7B2E0F4C-93A1-4D6E-B8C5-2F1A6D9E4C37}"
#define PCS_CAMERA_NAME L"Phone Cam Stream"

#define RETURN_IF_FAILED(expr) do { HRESULT _hr = (expr); if (FAILED(_hr)) return _hr; } while (0)
