#include "common.h"

#include <cstdio>

// Registers the virtual camera for this session and keeps it alive until stdin closes.
int wmain()
{
	HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
	if (SUCCEEDED(hr))
		hr = MFStartup(MF_VERSION);

	ComPtr<IMFVirtualCamera> camera;
	if (SUCCEEDED(hr))
	{
		hr = MFCreateVirtualCamera(
			MFVirtualCameraType_SoftwareCameraSource,
			MFVirtualCameraLifetime_Session,
			MFVirtualCameraAccess_CurrentUser,
			PCS_CAMERA_NAME,
			PCS_CLSID_STRING,
			nullptr,
			0,
			&camera);
	}
	if (SUCCEEDED(hr))
		hr = camera->Start(nullptr);

	if (FAILED(hr))
	{
		printf("error 0x%08lX\n", (unsigned long)hr);
		fflush(stdout);
		return 1;
	}

	printf("ready\n");
	fflush(stdout);

	while (getchar() != EOF)
	{
	}

	camera->Remove();
	camera.Reset();
	MFShutdown();
	CoUninitialize();
	return 0;
}
