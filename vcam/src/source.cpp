#include "stream.h"

std::atomic<long> g_objectCount{0};
static HMODULE g_module;

struct MediaSource final : AttributesImpl<IMFAttributes>, IMFMediaSourceEx, IMFGetService, IKsControl, IMFSampleAllocatorControl
{
	MediaSource() { ++g_objectCount; }
	~MediaSource() { --g_objectCount; }

	HRESULT Initialize(IMFAttributes* attributes)
	{
		if (attributes)
			RETURN_IF_FAILED(attributes->CopyAllItems(attrs_.Get()));

		ComPtr<IMFSensorProfileCollection> profiles;
		RETURN_IF_FAILED(MFCreateSensorProfileCollection(&profiles));

		ComPtr<IMFSensorProfile> profile;
		RETURN_IF_FAILED(MFCreateSensorProfile(KSCAMERAPROFILE_Legacy, 0, nullptr, &profile));
		RETURN_IF_FAILED(profile->AddProfileFilter(0, L"((RES==;FRT<=30,1;SUT==))"));
		RETURN_IF_FAILED(profiles->AddProfile(profile.Get()));

		profile.Reset();
		RETURN_IF_FAILED(MFCreateSensorProfile(KSCAMERAPROFILE_HighFrameRate, 0, nullptr, &profile));
		RETURN_IF_FAILED(profile->AddProfileFilter(0, L"((RES==;FRT>=60,1;SUT==))"));
		RETURN_IF_FAILED(profiles->AddProfile(profile.Get()));
		RETURN_IF_FAILED(SetUnknown(MF_DEVICEMFT_SENSORPROFILE_COLLECTION, profiles.Get()));

		stream_.Attach(new MediaStream());
		RETURN_IF_FAILED(stream_->Initialize(this));

		ComPtr<IMFStreamDescriptor> descriptor;
		RETURN_IF_FAILED(stream_->GetStreamDescriptor(&descriptor));
		IMFStreamDescriptor* descriptors[] = { descriptor.Get() };
		RETURN_IF_FAILED(MFCreatePresentationDescriptor(1, descriptors, &descriptor_));
		return MFCreateEventQueue(&queue_);
	}

	// IUnknown
	STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override
	{
		if (!ppv)
			return E_POINTER;
		if (riid == IID_IUnknown || riid == IID_IMFMediaEventGenerator || riid == IID_IMFMediaSource || riid == IID_IMFMediaSourceEx)
			*ppv = static_cast<IMFMediaSourceEx*>(this);
		else if (riid == IID_IMFAttributes)
			*ppv = static_cast<IMFAttributes*>(this);
		else if (riid == IID_IMFGetService)
			*ppv = static_cast<IMFGetService*>(this);
		else if (riid == __uuidof(IKsControl))
			*ppv = static_cast<IKsControl*>(this);
		else if (riid == IID_IMFSampleAllocatorControl)
			*ppv = static_cast<IMFSampleAllocatorControl*>(this);
		else
		{
			*ppv = nullptr;
			return E_NOINTERFACE;
		}
		AddRef();
		return S_OK;
	}
	PCS_REFCOUNT()

	// IMFMediaEventGenerator
	STDMETHODIMP BeginGetEvent(IMFAsyncCallback* callback, IUnknown* state) override
	{
		std::lock_guard lock(lock_);
		return queue_ ? queue_->BeginGetEvent(callback, state) : MF_E_SHUTDOWN;
	}

	STDMETHODIMP EndGetEvent(IMFAsyncResult* result, IMFMediaEvent** event) override
	{
		std::lock_guard lock(lock_);
		return queue_ ? queue_->EndGetEvent(result, event) : MF_E_SHUTDOWN;
	}

	STDMETHODIMP GetEvent(DWORD flags, IMFMediaEvent** event) override
	{
		ComPtr<IMFMediaEventQueue> queue;
		{
			std::lock_guard lock(lock_);
			queue = queue_;
		}
		return queue ? queue->GetEvent(flags, event) : MF_E_SHUTDOWN;
	}

	STDMETHODIMP QueueEvent(MediaEventType type, REFGUID extendedType, HRESULT status, const PROPVARIANT* value) override
	{
		std::lock_guard lock(lock_);
		return queue_ ? queue_->QueueEventParamVar(type, extendedType, status, value) : MF_E_SHUTDOWN;
	}

	// IMFMediaSource
	STDMETHODIMP CreatePresentationDescriptor(IMFPresentationDescriptor** descriptor) override
	{
		if (!descriptor)
			return E_POINTER;
		std::lock_guard lock(lock_);
		return descriptor_ ? descriptor_->Clone(descriptor) : MF_E_SHUTDOWN;
	}

	STDMETHODIMP GetCharacteristics(DWORD* characteristics) override
	{
		if (!characteristics)
			return E_POINTER;
		*characteristics = MFMEDIASOURCE_IS_LIVE;
		return S_OK;
	}

	STDMETHODIMP Pause() override { return MF_E_INVALID_STATE_TRANSITION; }

	STDMETHODIMP Shutdown() override
	{
		std::lock_guard lock(lock_);
		if (!queue_)
			return MF_E_SHUTDOWN;
		queue_->Shutdown();
		queue_.Reset();
		stream_->Shutdown();
		descriptor_.Reset();
		return S_OK;
	}

	STDMETHODIMP Start(IMFPresentationDescriptor* descriptor, const GUID* timeFormat, const PROPVARIANT* startPosition) override
	{
		if (!descriptor || !startPosition)
			return E_POINTER;
		if (timeFormat && *timeFormat != GUID_NULL)
			return E_INVALIDARG;

		std::lock_guard lock(lock_);
		if (!queue_ || !descriptor_)
			return MF_E_SHUTDOWN;

		DWORD count = 0;
		RETURN_IF_FAILED(descriptor->GetStreamDescriptorCount(&count));
		if (count != 1)
			return E_INVALIDARG;

		BOOL selected = FALSE;
		ComPtr<IMFStreamDescriptor> streamDescriptor;
		RETURN_IF_FAILED(descriptor->GetStreamDescriptorByIndex(0, &selected, &streamDescriptor));

		MF_STREAM_STATE state;
		RETURN_IF_FAILED(stream_->GetStreamState(&state));
		const bool running = state != MF_STREAM_STATE_STOPPED;

		if (selected && !running)
		{
			RETURN_IF_FAILED(descriptor_->SelectStream(0));
			RETURN_IF_FAILED(queue_->QueueEventParamUnk(MENewStream, GUID_NULL, S_OK, static_cast<IMFMediaStream2*>(stream_.Get())));

			ComPtr<IMFMediaTypeHandler> handler;
			ComPtr<IMFMediaType> type;
			RETURN_IF_FAILED(streamDescriptor->GetMediaTypeHandler(&handler));
			RETURN_IF_FAILED(handler->GetCurrentMediaType(&type));
			RETURN_IF_FAILED(stream_->Start(type.Get()));
		}
		else if (!selected && running)
		{
			RETURN_IF_FAILED(descriptor_->DeselectStream(0));
			RETURN_IF_FAILED(stream_->Stop());
		}

		PROPVARIANT time;
		InitPropVariantFromInt64(MFGetSystemTime(), &time);
		return queue_->QueueEventParamVar(MESourceStarted, GUID_NULL, S_OK, &time);
	}

	STDMETHODIMP Stop() override
	{
		std::lock_guard lock(lock_);
		if (!queue_ || !descriptor_)
			return MF_E_SHUTDOWN;

		MF_STREAM_STATE state;
		RETURN_IF_FAILED(stream_->GetStreamState(&state));
		if (state != MF_STREAM_STATE_STOPPED)
			RETURN_IF_FAILED(stream_->Stop());
		descriptor_->DeselectStream(0);

		PROPVARIANT time;
		InitPropVariantFromInt64(MFGetSystemTime(), &time);
		return queue_->QueueEventParamVar(MESourceStopped, GUID_NULL, S_OK, &time);
	}

	// IMFMediaSourceEx
	STDMETHODIMP GetSourceAttributes(IMFAttributes** attributes) override
	{
		if (!attributes)
			return E_POINTER;
		*attributes = static_cast<IMFAttributes*>(this);
		AddRef();
		return S_OK;
	}

	STDMETHODIMP GetStreamAttributes(DWORD streamId, IMFAttributes** attributes) override
	{
		if (!attributes)
			return E_POINTER;
		*attributes = nullptr;
		if (streamId != 0)
			return MF_E_INVALIDSTREAMNUMBER;
		*attributes = static_cast<IMFAttributes*>(stream_.Get());
		(*attributes)->AddRef();
		return S_OK;
	}

	STDMETHODIMP SetD3DManager(IUnknown*) override { return S_OK; }

	// IMFGetService
	STDMETHODIMP GetService(REFGUID, REFIID, LPVOID* object) override
	{
		if (object)
			*object = nullptr;
		return MF_E_UNSUPPORTED_SERVICE;
	}

	// IMFSampleAllocatorControl
	STDMETHODIMP SetDefaultAllocator(DWORD streamId, IUnknown* allocator) override
	{
		if (!allocator)
			return E_POINTER;
		if (streamId != 0)
			return MF_E_INVALIDSTREAMNUMBER;
		return stream_->SetAllocator(allocator);
	}

	STDMETHODIMP GetAllocatorUsage(DWORD streamId, DWORD* inputStreamId, MFSampleAllocatorUsage* usage) override
	{
		if (!inputStreamId || !usage)
			return E_POINTER;
		if (streamId != 0)
			return MF_E_INVALIDSTREAMNUMBER;
		*inputStreamId = streamId;
		*usage = MFSampleAllocatorUsage_UsesProvidedAllocator;
		return S_OK;
	}

	// IKsControl
	STDMETHODIMP KsProperty(PKSPROPERTY, ULONG, LPVOID, ULONG, ULONG*) override { return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND); }
	STDMETHODIMP KsMethod(PKSMETHOD, ULONG, LPVOID, ULONG, ULONG*) override { return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND); }
	STDMETHODIMP KsEvent(PKSEVENT, ULONG, LPVOID, ULONG, ULONG*) override { return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND); }

private:
	std::mutex lock_;
	ComPtr<MediaStream> stream_;
	ComPtr<IMFMediaEventQueue> queue_;
	ComPtr<IMFPresentationDescriptor> descriptor_;
};

struct Activator final : AttributesImpl<IMFActivate>
{
	Activator() { ++g_objectCount; }
	~Activator() { --g_objectCount; }

	HRESULT Initialize()
	{
		RETURN_IF_FAILED(SetUINT32(MF_VIRTUALCAMERA_PROVIDE_ASSOCIATED_CAMERA_SOURCES, 1));
		RETURN_IF_FAILED(SetGUID(MFT_TRANSFORM_CLSID_Attribute, CLSID_PhoneCamSource));
		source_.Attach(new MediaSource());
		return source_->Initialize(this);
	}

	STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override
	{
		if (!ppv)
			return E_POINTER;
		if (riid == IID_IUnknown || riid == IID_IMFAttributes || riid == IID_IMFActivate)
		{
			*ppv = static_cast<IMFActivate*>(this);
			AddRef();
			return S_OK;
		}
		*ppv = nullptr;
		return E_NOINTERFACE;
	}
	PCS_REFCOUNT()

	STDMETHODIMP ActivateObject(REFIID riid, void** ppv) override
	{
		if (!ppv)
			return E_POINTER;
		*ppv = nullptr;
		return source_ ? source_->QueryInterface(riid, ppv) : MF_E_SHUTDOWN;
	}

	STDMETHODIMP ShutdownObject() override { return S_OK; }

	STDMETHODIMP DetachObject() override
	{
		source_.Reset();
		return S_OK;
	}

private:
	ComPtr<MediaSource> source_;
};

struct ClassFactory final : IClassFactory
{
	STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override
	{
		if (!ppv)
			return E_POINTER;
		if (riid == IID_IUnknown || riid == IID_IClassFactory)
		{
			*ppv = static_cast<IClassFactory*>(this);
			AddRef();
			return S_OK;
		}
		*ppv = nullptr;
		return E_NOINTERFACE;
	}
	PCS_REFCOUNT()

	STDMETHODIMP CreateInstance(IUnknown* outer, REFIID riid, void** ppv) override
	{
		if (!ppv)
			return E_POINTER;
		*ppv = nullptr;
		if (outer)
			return CLASS_E_NOAGGREGATION;

		ComPtr<Activator> activator;
		activator.Attach(new Activator());
		RETURN_IF_FAILED(activator->Initialize());
		return activator->QueryInterface(riid, ppv);
	}

	STDMETHODIMP LockServer(BOOL lock) override
	{
		if (lock)
			++g_objectCount;
		else
			--g_objectCount;
		return S_OK;
	}
};

BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID)
{
	if (reason == DLL_PROCESS_ATTACH)
	{
		g_module = module;
		DisableThreadLibraryCalls(module);
	}
	return TRUE;
}

STDAPI DllCanUnloadNow()
{
	return g_objectCount ? S_FALSE : S_OK;
}

STDAPI DllGetClassObject(REFCLSID clsid, REFIID riid, LPVOID* ppv)
{
	if (!ppv)
		return E_POINTER;
	*ppv = nullptr;
	if (clsid != CLSID_PhoneCamSource)
		return CLASS_E_CLASSNOTAVAILABLE;

	ComPtr<ClassFactory> factory;
	factory.Attach(new ClassFactory());
	return factory->QueryInterface(riid, ppv);
}

// Must live in HKLM: the camera frame server runs as a service and cannot see per-user registrations.
static const wchar_t kRegistryPath[] = L"Software\\Classes\\CLSID\\" PCS_CLSID_STRING;

STDAPI DllRegisterServer()
{
	wchar_t path[MAX_PATH];
	const DWORD length = GetModuleFileNameW(g_module, path, MAX_PATH);
	if (!length || length == MAX_PATH)
		return E_FAIL;

	HKEY key;
	const std::wstring subkey = std::wstring(kRegistryPath) + L"\\InprocServer32";
	LSTATUS status = RegCreateKeyExW(HKEY_LOCAL_MACHINE, subkey.c_str(), 0, nullptr, 0, KEY_WRITE, nullptr, &key, nullptr);
	if (status != ERROR_SUCCESS)
		return HRESULT_FROM_WIN32(status);

	const wchar_t model[] = L"Both";
	status = RegSetValueExW(key, nullptr, 0, REG_SZ, (const BYTE*)path, (length + 1) * sizeof(wchar_t));
	if (status == ERROR_SUCCESS)
		status = RegSetValueExW(key, L"ThreadingModel", 0, REG_SZ, (const BYTE*)model, sizeof(model));
	RegCloseKey(key);
	return HRESULT_FROM_WIN32(status);
}

STDAPI DllUnregisterServer()
{
	const LSTATUS status = RegDeleteTreeW(HKEY_LOCAL_MACHINE, kRegistryPath);
	return status == ERROR_FILE_NOT_FOUND ? S_OK : HRESULT_FROM_WIN32(status);
}
