import { useRef, useState, useEffect, useCallback, useId } from 'react'
import {
  calculateDistanceMeters,
  formatCoordPair,
  getGoogleMapsUrl,
  getLocationMatchMeta,
} from '../utils/geoLocation.js'
import { getSyncedJakartaNow, syncNtpTime } from '../utils/ntpTime.js'
import { compressImage, fileToDataUrl } from '../utils/imageCompressor.js'

function parseTimeMinutes(timeStr) {
  if (!timeStr) return null
  const [h, m] = String(timeStr).split(':').map(Number)
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null
  return h * 60 + m
}

function formatDiffLabel(diffMenit) {
  const abs = Math.abs(Number(diffMenit) || 0)
  const j = Math.floor(abs / 60)
  const m = abs % 60
  if (j > 0 && m > 0) return `${j} jam ${m} menit`
  if (j > 0) return `${j} jam`
  return `${m} menit`
}

function evaluateDepartureSchedule(actualJam, standardJam = '17:00:00', isOvernight = false) {
  const actualMinRaw = parseTimeMinutes(actualJam)
  const stdStr = standardJam || '17:00:00'
  const stdMin = parseTimeMinutes(stdStr)
  if (actualMinRaw === null || stdMin === null) {
    return {
      status: 'sesuai',
      diffMinutes: 0,
      standardShort: stdStr.slice(0, 5),
      actualShort: actualJam ? String(actualJam).slice(0, 5) : '—',
    }
  }
  let actualMin = actualMinRaw
  if (isOvernight && actualMin < stdMin) {
    actualMin += 1440
  }
  const diffMinutes = actualMin - stdMin
  let status = 'sesuai'
  if (diffMinutes > 5) status = 'lebih'
  else if (diffMinutes < -5) status = 'kurang'
  return {
    status,
    diffMinutes,
    standardShort: stdStr.slice(0, 5),
    actualShort: String(actualJam).slice(0, 5),
  }
}

/**
 * KameraAbsensi — Dialog kamera langsung (<dialog> native) + GPS untuk absensi pekerjaan.
 * Menampilkan perbandingan real-time antara koordinat GPS pekerja dan titik lokasi pekerjaan.
 */
export default function KameraAbsensi({
  mode = 'masuk',
  job = null,
  onCapture,
  onCancel,
  isSubmitting = false,
  submitError = '',
}) {
  const dialogRef = useRef(null)
  const videoRef = useRef(null)
  const canvasRef = useRef(null)
  const streamRef = useRef(null)
  const pointerStartedOutsideRef = useRef(false)
  const titleId = useId()
  const noteInputId = useId()

  const [fase, setFase] = useState('loading') // 'loading' | 'kamera' | 'preview' | 'error'
  const [errorMsg, setErrorMsg] = useState('')
  const [snapshot, setSnapshot] = useState(null)
  const [lokasi, setLokasi] = useState(null) // { lat, lng, coordText, alamat }
  const [lokasiError, setLokasiError] = useState('')
  const [loadingLokasi, setLoadingLokasi] = useState(true)
  const [facingMode, setFacingMode] = useState('user')
  const [catatan, setCatatan] = useState('')
  const [isOvernight, setIsOvernight] = useState(false)
  const [capturedNtp, setCapturedNtp] = useState(null)
  const [isTugasLuar, setIsTugasLuar] = useState(false)
  const [alasanTugasLuar, setAlasanTugasLuar] = useState('')
  const [showDepartureConfirm, setShowDepartureConfirm] = useState(false)
  const [processingPhoto, setProcessingPhoto] = useState(false)
  const [konfirmasiJamPulang, setKonfirmasiJamPulang] = useState('sesuai')
  const [selisihPulangMenit, setSelisihPulangMenit] = useState(0)
  const [catatanPulang, setCatatanPulang] = useState('')

  const stopCameraStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
  }, [])

  const fetchCurrentLocation = useCallback(async () => {
    setLoadingLokasi(true)
    setLokasiError('')

    if (!navigator.geolocation) {
      setLokasiError('Browser atau perangkat tidak mendukung GPS / geolokasi.')
      setLoadingLokasi(false)
      return null
    }

    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          const lat = Number(pos.coords.latitude)
          const lng = Number(pos.coords.longitude)
          const coordText = formatCoordPair(lat, lng)
          let alamat = coordText

          try {
            const res = await fetch(
              `https://nominatim.openstreetmap.org/reverse?lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&format=json&accept-language=id`,
              { headers: { 'Accept-Language': 'id' } },
            )
            if (res.ok) {
              const data = await res.json()
              if (data?.display_name) alamat = data.display_name
            }
          } catch {
            // Fallback ke string koordinat jika reverse geocoding gagal/offline
          }

          const resolved = { lat, lng, coordText, alamat }
          setLokasi(resolved)
          setLoadingLokasi(false)
          resolve(resolved)
        },
        (err) => {
          const message =
            err.code === 1
              ? 'Izin akses lokasi GPS ditolak. Aktifkan izin lokasi browser lalu klik Deteksi Ulang GPS.'
              : 'Gagal mendeteksi titik GPS. Pastikan layanan lokasi aktif lalu coba lagi.'
          setLokasiError(message)
          setLoadingLokasi(false)
          resolve(null)
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 },
      )
    })
  }, [])

  const startCamera = useCallback(
    async (facing = facingMode) => {
      stopCameraStream()
      setFase('loading')
      setErrorMsg('')

      if (!navigator.mediaDevices?.getUserMedia) {
        setErrorMsg('Browser tidak mendukung akses kamera langsung (getUserMedia).')
        setFase('error')
        return
      }

      try {
        let stream
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          })
        } catch {
          // Fallback otomatis ke kamera apa pun yang tersedia (mis. webcam laptop)
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          })
        }

        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          await videoRef.current.play()
        }
        setFase('kamera')
      } catch (err) {
        setErrorMsg(
          err?.name === 'NotAllowedError'
            ? 'Izin kamera ditolak. Mohon izinkan akses kamera di pengaturan browser Anda.'
            : `Kamera langsung tidak dapat diakses: ${err?.message || 'Perangkat tidak ditemukan'}`,
        )
        setFase('error')
      }
    },
    [facingMode, stopCameraStream],
  )

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      dialog.showModal()
    }
    syncNtpTime({ force: true })
    startCamera('user')
    fetchCurrentLocation()

    return () => {
      stopCameraStream()
      if (dialog?.open) {
        dialog.close()
      }
    }
  }, [fetchCurrentLocation, startCamera, stopCameraStream])

  const handleCancelEvent = (event) => {
    event.preventDefault()
    if (isSubmitting) return
    stopCameraStream()
    onCancel?.()
  }

  const handleDialogPointerDown = (event) => {
    const dialog = dialogRef.current
    if (!dialog) return
    const rect = dialog.getBoundingClientRect()
    pointerStartedOutsideRef.current =
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
  }

  const handleDialogPointerUp = (event) => {
    if (isSubmitting) return
    const dialog = dialogRef.current
    if (!dialog || !pointerStartedOutsideRef.current) return
    const rect = dialog.getBoundingClientRect()
    const releasedOutside =
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    if (releasedOutside) {
      stopCameraStream()
      onCancel?.()
    }
  }

  const handleAmbilFoto = async () => {
    if (!videoRef.current || !canvasRef.current || processingPhoto) return
    const video = videoRef.current
    const canvas = canvasRef.current
    const sourceWidth = video.videoWidth || 1280
    const sourceHeight = video.videoHeight || 720
    const scale = Math.min(1, 1280 / sourceWidth, 1280 / sourceHeight)
    canvas.width = Math.max(1, Math.round(sourceWidth * scale))
    canvas.height = Math.max(1, Math.round(sourceHeight * scale))

    const ctx = canvas.getContext('2d')
    ctx.save()
    if (facingMode === 'user') {
      ctx.translate(canvas.width, 0)
      ctx.scale(-1, 1)
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    ctx.restore()

    setProcessingPhoto(true)
    let dataURL
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78))
      if (!blob) throw new Error('Foto kamera tidak dapat diproses.')
      const photoFile = new File([blob], `absensi_${Date.now()}.jpg`, { type: 'image/jpeg' })
      const compressed = await compressImage(photoFile, { maxWidth: 1280, maxHeight: 1280, quality: 0.78 })
      dataURL = await fileToDataUrl(compressed.file)
    } catch (error) {
      setErrorMsg(error?.message || 'Gagal mengompres foto absensi. Silakan coba lagi.')
      setProcessingPhoto(false)
      return
    }
    setProcessingPhoto(false)
    const ntpNow = getSyncedJakartaNow()
    setCapturedNtp(ntpNow)
    setSnapshot(dataURL)
    stopCameraStream()
    setFase('preview')
    if (mode === 'pulang') {
      const actualTime = ntpNow?.jam || new Date().toTimeString().slice(0, 8)
      const evalDep = evaluateDepartureSchedule(actualTime, job?.jam_pulang_standar || '17:00:00', isOvernight)
      setKonfirmasiJamPulang(evalDep.status)
      setSelisihPulangMenit(evalDep.diffMinutes)
      setShowDepartureConfirm(true)
    }
    if (!lokasi?.coordText && !loadingLokasi) {
      fetchCurrentLocation()
    }
  }

  const handleUlangi = () => {
    setSnapshot(null)
    setCapturedNtp(null)
    setShowDepartureConfirm(false)
    startCamera(facingMode)
  }

  const handleFlip = () => {
    const nextFacing = facingMode === 'user' ? 'environment' : 'user'
    setFacingMode(nextFacing)
    startCamera(nextFacing)
  }

  const handleSubmitFoto = async () => {
    if (!snapshot || !lokasi?.coordText || !isLocationAllowed || isSubmitting) return
    const finalNoteParts = []
    if (isTugasLuar) {
      finalNoteParts.push(`[Tugas Luar: ${alasanTugasLuar.trim() || 'Antar Barang / Dinas Lapangan'}]`)
    }
    if (catatan.trim()) {
      finalNoteParts.push(catatan.trim())
    }
    await onCapture?.({
      foto: snapshot,
      titik_lokasi: lokasi.coordText,
      lokasi,
      catatan: finalNoteParts.join(' ').trim(),
      is_overnight: isOvernight,
      konfirmasi_jam_pulang: mode === 'pulang' ? konfirmasiJamPulang : undefined,
      selisih_pulang_menit: mode === 'pulang' ? selisihPulangMenit : undefined,
      catatan_pulang: mode === 'pulang' ? catatanPulang.trim() : undefined,
    })
  }

  const isMasuk = mode === 'masuk'
  const isWfh = job?.metode_lokasi === 'wfh'
  const radiusMeters = Number(job?.radius_meter || 100)
  const distanceMeters = calculateDistanceMeters(lokasi?.coordText, job?.titik_lokasi)
  const locationMeta = isWfh
    ? { label: 'Tugas Luar / Mobile · Bebas Radius', toneClass: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20' }
    : isTugasLuar
      ? { label: 'Tugas Luar · Izin Lapangan', toneClass: 'bg-blue-50 text-blue-700 ring-1 ring-blue-600/20' }
      : getLocationMatchMeta(
        distanceMeters,
        Boolean(job?.titik_lokasi && String(job.titik_lokasi).trim()),
        Boolean(lokasi?.coordText),
        radiusMeters,
      )
  const hasJobCoords = Boolean(job?.titik_lokasi && String(job.titik_lokasi).trim())
  const isLocationAllowed = Boolean(lokasi?.coordText) && (isWfh || isTugasLuar || (hasJobCoords && distanceMeters !== null && distanceMeters <= radiusMeters))
  const isJobRunning = String(job?.status || '') === 'berjalan'
  const canSubmitAttendance = isLocationAllowed && (!isMasuk || isJobRunning)
  const attendanceBlockMessage = !isWfh && !hasJobCoords
    ? 'Absensi terkunci karena titik GPS pekerjaan belum ditetapkan Admin.'
    : !lokasi?.coordText
      ? (lokasiError || 'Aktifkan GPS dan deteksi lokasi Anda untuk melanjutkan.')
      : !isWfh && !isLocationAllowed
        ? `Lokasi Anda di luar radius pekerjaan (${distanceMeters} m dari batas ${radiusMeters} m). Jika sedang antar barang atau dinas luar, aktifkan opsi Tugas Luar di bawah.`
        : (isMasuk && !isJobRunning ? 'Absensi masuk hanya dapat dilakukan saat status pekerjaan Sedang Berjalan.' : '')
  const headerAccent = isMasuk ? 'text-emerald-700' : 'text-rose-700'
  const jobMapUrl = getGoogleMapsUrl(job?.titik_lokasi)
  const workerMapUrl = getGoogleMapsUrl(lokasi?.coordText)

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={handleCancelEvent}
      onPointerDown={handleDialogPointerDown}
      onPointerUp={handleDialogPointerUp}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-2xl backdrop:bg-slate-950/60 backdrop:backdrop-blur-xs"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-slate-100 bg-slate-50/80 px-5 py-4">
        <div className="min-w-0">
          <h2 id={titleId} className={`text-base font-bold ${headerAccent}`}>
            {isMasuk ? '📸 Ambil Absen Masuk' : '🏠 Ambil Absen Pulang'}
          </h2>
          {job?.nama_pekerjaan && (
            <p className="mt-0.5 truncate text-xs font-semibold text-slate-800">
              Pekerjaan: {job.nama_pekerjaan}
            </p>
          )}
          <p className="mt-0.5 text-[11px] text-slate-500">
            Foto kamera langsung &amp; titik GPS akan dikirim untuk persetujuan Admin.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (isSubmitting) return
            stopCameraStream()
            onCancel?.()
          }}
          disabled={isSubmitting}
          aria-label="Tutup dialog kamera"
          className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50"
        >
          ✕
        </button>
      </div>

      {/* Body */}
      <div className="max-h-[75vh] space-y-4 overflow-y-auto p-5">
        {/* Ringkasan Titik Lokasi Pekerjaan vs GPS Anda */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 text-xs space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-bold text-slate-800">Verifikasi Titik GPS Lokasi</span>
            <div className="flex items-center gap-2">
              {!loadingLokasi && (
                <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${locationMeta.toneClass}`}>
                  {locationMeta.label}
                </span>
              )}
              <button
                type="button"
                onClick={fetchCurrentLocation}
                disabled={loadingLokasi || isSubmitting}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                {loadingLokasi ? 'Mendeteksi...' : 'Deteksi Ulang GPS'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="rounded-xl border border-slate-200/80 bg-white p-3 space-y-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Lokasi Proyek Kerja
              </p>
              <p className="font-bold text-slate-800 text-xs">
                {isWfh ? 'WFH · Lokasi Bebas' : (job?.lokasi || 'Alamat lokasi belum diisi')}
              </p>
              {!isWfh && (
                <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1">
                  <span>Batas Radius: <strong className="text-slate-700">{radiusMeters} meter</strong></span>
                  {jobMapUrl && (
                    <a
                      href={jobMapUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-semibold text-emerald-700 hover:underline"
                    >
                      Buka Peta Proyek ↗
                    </a>
                  )}
                </div>
              )}
            </div>

            <div className={`rounded-xl border p-3 space-y-1 ${
              loadingLokasi
                ? 'border-slate-200 bg-white'
                : isLocationAllowed
                  ? 'border-emerald-200 bg-emerald-50/50'
                  : 'border-rose-200 bg-rose-50/50'
            }`}>
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Posisi Anda Saat Ini
              </p>
              {loadingLokasi ? (
                <p className="text-[11px] font-medium text-slate-500 animate-pulse">
                  📡 Sedang menghubungkan GPS HP Anda...
                </p>
              ) : lokasi ? (
                <>
                  <div className="flex items-center gap-1.5 font-bold text-xs">
                    {isLocationAllowed ? (
                      <span className="text-emerald-700">✓ Berada di Lokasi Proyek</span>
                    ) : (
                      <span className="text-rose-700">⚠ Di Luar Radius Proyek</span>
                    )}
                    {distanceMeters !== null && !isWfh && (
                      <span className="text-[11px] font-normal text-slate-600">
                        ({distanceMeters} m dari titik)
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-600 line-clamp-1">{lokasi.alamat || 'Alamat terdeteksi'}</p>
                  {workerMapUrl && (
                    <div className="pt-0.5">
                      <a
                        href={workerMapUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[11px] font-semibold text-blue-600 hover:underline"
                      >
                        Lihat Posisi Saya di Google Maps ↗
                      </a>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-[11px] font-medium text-rose-600">
                  {lokasiError || 'GPS belum aktif. Aktifkan lokasi di HP Anda.'}
                </p>
              )}
            </div>
          </div>
        </div>

        {!canSubmitAttendance && (
          <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-800">
            {attendanceBlockMessage}
          </div>
        )}

        {!isWfh && distanceMeters !== null && distanceMeters > radiusMeters && (
          <div className="rounded-xl border border-blue-200 bg-blue-50/80 p-3.5 space-y-2 text-xs">
            <div className="flex items-center gap-1.5 font-bold text-blue-900">
              <span>🚚 Sedang Antar Barang / Tugas di Luar Lokasi Proyek?</span>
            </div>
            <p className="text-[11px] text-blue-800 leading-relaxed">
              Jika hari ini Anda ditugaskan mengantar besi/material ke tempat lain, aktifkan opsi di bawah agar absensi dapat dikirim ke Admin:
            </p>
            <label className="flex cursor-pointer items-center gap-2 pt-1 font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={isTugasLuar}
                onChange={(e) => setIsTugasLuar(e.target.checked)}
                className="h-4 w-4 rounded border-blue-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Saya sedang tugas luar / antar barang di lokasi ini</span>
            </label>
            {isTugasLuar && (
              <input
                type="text"
                value={alasanTugasLuar}
                onChange={(e) => setAlasanTugasLuar(e.target.value)}
                placeholder="Keterangan tugas (Contoh: Antar besi ke gudang / customer)"
                className="w-full rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
              />
            )}
          </div>
        )}

        {/* Status Error Submit dari Parent */}
        {submitError && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800"
          >
            {submitError}
          </div>
        )}

        {/* Kamera View */}
        {fase === 'loading' && (
          <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-slate-50 py-14">
            <div className="h-9 w-9 animate-spin rounded-full border-3 border-slate-200 border-t-emerald-600" />
            <p className="mt-3 text-xs font-medium text-slate-500">Menyiapkan kamera langsung...</p>
          </div>
        )}

        {fase === 'error' && (
          <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-8 text-center">
            <p className="text-sm font-bold text-rose-800">Kamera Tidak Tersedia</p>
            <p className="text-xs text-rose-700">{errorMsg}</p>
            <button
              type="button"
              onClick={() => startCamera(facingMode)}
              className="rounded-xl border border-rose-300 bg-white px-4 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-50"
            >
              Coba Aktifkan Kamera Lagi
            </button>
          </div>
        )}

        {fase === 'kamera' && (
          <div className="relative overflow-hidden rounded-xl bg-slate-950">
            <video
              ref={videoRef}
              playsInline
              muted
              style={{ transform: facingMode === 'user' ? 'scaleX(-1)' : 'none' }}
              className="block max-h-80 w-full object-cover"
            />
            <div className="pointer-events-none absolute inset-0 border-2 border-white/15" />
            <span
              className={`absolute top-3 left-3 rounded-full px-3 py-1 text-[11px] font-bold text-white shadow ${
                isMasuk ? 'bg-emerald-600/90' : 'bg-rose-600/90'
              }`}
            >
              {isMasuk ? 'Kamera Absen Masuk' : 'Kamera Absen Pulang'}
            </span>
            <button
              type="button"
              onClick={handleFlip}
              aria-label="Ganti kamera depan atau belakang"
              className="absolute top-3 right-3 rounded-lg bg-slate-900/70 px-2.5 py-1.5 text-xs font-semibold text-white backdrop-blur-xs hover:bg-slate-900"
            >
              Ganti Kamera
            </button>
          </div>
        )}

        {fase === 'preview' && snapshot && (
          <div className="space-y-3">
            <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-slate-950">
              <img
                src={snapshot}
                alt={`Hasil foto absen ${isMasuk ? 'masuk' : 'pulang'} di lokasi pekerjaan`}
                className="block max-h-72 w-full object-cover"
              />
              <span className="absolute right-2.5 bottom-2.5 rounded-md bg-slate-950/75 px-2.5 py-1 font-mono text-[11px] text-white">
                {(capturedNtp || getSyncedJakartaNow()).previewLabel} WIB
                {lokasi?.coordText ? ` • ${lokasi.coordText}` : ''}
              </span>
            </div>

            {isMasuk ? (
              <div>
                <label htmlFor={noteInputId} className="mb-1 block text-xs font-semibold text-slate-700">
                  Catatan Pekerjaan Saat Absen (Opsional)
                </label>
                <input
                  id={noteInputId}
                  type="text"
                  maxLength={200}
                  value={catatan}
                  onChange={(e) => setCatatan(e.target.value)}
                  placeholder="Contoh: Tiba di lokasi, mulai pengecekan instalasi"
                  className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs text-slate-800 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            ) : (
              <div className="space-y-2.5">
                <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={isOvernight}
                    onChange={(e) => {
                      const nextOvernight = e.target.checked
                      setIsOvernight(nextOvernight)
                      const actualTime = capturedNtp?.jam || new Date().toTimeString().slice(0, 8)
                      const evalDep = evaluateDepartureSchedule(actualTime, job?.jam_pulang_standar || '17:00:00', nextOvernight)
                      setKonfirmasiJamPulang(evalDep.status)
                      setSelisihPulangMenit(evalDep.diffMinutes)
                    }}
                    className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>Shift malam (pekerjaan melewati pukul 00:00)</span>
                </label>

                {/* Ringkasan Status Konfirmasi Jam Pulang */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/90 px-3.5 py-2.5 text-xs">
                  <div>
                    <p className="font-bold text-slate-800">
                      Konfirmasi Jam Pulang:{' '}
                      <span
                        className={
                          konfirmasiJamPulang === 'sesuai'
                            ? 'text-emerald-700'
                            : konfirmasiJamPulang === 'lebih'
                              ? 'text-blue-700'
                              : 'text-amber-700'
                        }
                      >
                        {konfirmasiJamPulang === 'sesuai'
                          ? 'Sesuai Jadwal'
                          : konfirmasiJamPulang === 'lebih'
                            ? `Lebih dari Jadwal (+${formatDiffLabel(selisihPulangMenit)})`
                            : `Kurang dari Jadwal (-${formatDiffLabel(selisihPulangMenit)})`}
                      </span>
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Jadwal pulang: {(job?.jam_pulang_standar || '17:00').slice(0, 5)} WIB • Aktual: {(capturedNtp?.jamMenit || '—')} WIB
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowDepartureConfirm(true)}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-100"
                  >
                    Ubah Konfirmasi
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <canvas ref={canvasRef} className="hidden" />
      </div>

      {/* Footer Actions */}
      <div className="flex items-center justify-end gap-2.5 border-t border-slate-100 bg-slate-50/70 px-5 py-3.5">
        {fase === 'kamera' && (
          <>
            <button
              type="button"
              onClick={() => {
                stopCameraStream()
                onCancel?.()
              }}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Batal
            </button>
            <button
              type="button"
              id="btn-ambil-foto"
              onClick={handleAmbilFoto}
              disabled={loadingLokasi || !canSubmitAttendance || isSubmitting || processingPhoto}
              className="flex-1 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              📸 Ambil Foto Langsung
            </button>
          </>
        )}

        {fase === 'preview' && (
          <>
            <button
              type="button"
              onClick={handleUlangi}
              disabled={isSubmitting}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              Foto Ulang
            </button>
            <button
              type="button"
              id="btn-gunakan-foto"
              onClick={handleSubmitFoto}
              disabled={loadingLokasi || !canSubmitAttendance || isSubmitting}
              className={`flex-1 rounded-xl px-4 py-2.5 text-xs font-bold text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${
                isMasuk ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {isSubmitting
                ? 'Mengirim Absen ke Admin...'
                : loadingLokasi
                  ? 'Menunggu Titik GPS...'
                  : !canSubmitAttendance
                    ? (isMasuk && !isJobRunning ? 'Pekerjaan Belum Berjalan' : 'Penuhi Syarat Lokasi GPS')
                    : isMasuk
                      ? '✅ Kirim Absen Masuk'
                      : '✅ Kirim Absen Pulang'}
            </button>
          </>
        )}

        {(fase === 'error' || fase === 'loading') && (
          <button
            type="button"
            onClick={() => {
              stopCameraStream()
              onCancel?.()
            }}
            className="w-full rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
          >
            Tutup
          </button>
        )}
      </div>

      {/* POP-UP KONFIRMASI JAM PULANG SETELAH AMBIL FOTO */}
      {showDepartureConfirm && !isMasuk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="border-b border-slate-100 bg-gradient-to-r from-slate-900 to-slate-800 px-5 py-4 text-white">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <span>⏰ Konfirmasi Jam Pulang Pekerjaan</span>
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-300">
                Konfirmasikan kesesuaian jam pulang Anda agar dapat ditinjau Admin saat persetujuan absensi.
              </p>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {/* Perbandingan Jam */}
              <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3">
                <div>
                  <span className="text-[11px] text-slate-500 block">Jam Pulang Ditetapkan</span>
                  <strong className="font-mono text-sm text-slate-900">
                    {(job?.jam_pulang_standar || '17:00').slice(0, 5)} WIB
                  </strong>
                </div>
                <div className="text-right">
                  <span className="text-[11px] text-slate-500 block">Jam Pulang Aktual</span>
                  <strong className="font-mono text-sm text-rose-700">
                    {capturedNtp?.jamMenit || '—'} WIB
                  </strong>
                </div>
                <div className="col-span-2 border-t border-slate-200 pt-2 flex items-center justify-between">
                  <span className="text-slate-600 font-medium">Selisih Waktu:</span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                      selisihPulangMenit > 5
                        ? 'bg-blue-100 text-blue-800'
                        : selisihPulangMenit < -5
                          ? 'bg-amber-100 text-amber-800'
                          : 'bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {selisihPulangMenit > 5
                      ? `Lebih +${formatDiffLabel(selisihPulangMenit)}`
                      : selisihPulangMenit < -5
                        ? `Kurang -${formatDiffLabel(selisihPulangMenit)}`
                        : 'Tepat Waktu / Sesuai Jadwal'}
                  </span>
                </div>
              </div>

              {/* Pilihan Konfirmasi */}
              <div className="space-y-2">
                <p className="font-bold text-slate-800">Pilih Konfirmasi Jam Pulang:</p>

                <label
                  className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition ${
                    konfirmasiJamPulang === 'sesuai'
                      ? 'border-emerald-500 bg-emerald-50/70 ring-1 ring-emerald-500/30'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="konfirmasi_pulang"
                    value="sesuai"
                    checked={konfirmasiJamPulang === 'sesuai'}
                    onChange={() => setKonfirmasiJamPulang('sesuai')}
                    className="mt-0.5 h-4 w-4 text-emerald-600 focus:ring-emerald-500"
                  />
                  <div>
                    <span className="font-bold text-slate-900 block">✅ Sesuai jam yang ditetapkan</span>
                    <span className="text-[11px] text-slate-500">Jam pulang sesuai dengan jadwal kerja proyek.</span>
                  </div>
                </label>

                <label
                  className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition ${
                    konfirmasiJamPulang === 'lebih'
                      ? 'border-blue-500 bg-blue-50/70 ring-1 ring-blue-500/30'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="konfirmasi_pulang"
                    value="lebih"
                    checked={konfirmasiJamPulang === 'lebih'}
                    onChange={() => setKonfirmasiJamPulang('lebih')}
                    className="mt-0.5 h-4 w-4 text-blue-600 focus:ring-blue-500"
                  />
                  <div>
                    <span className="font-bold text-slate-900 block">⏱️ Lebih dari jam yang ditetapkan</span>
                    <span className="text-[11px] text-slate-500">Pulang melewati jadwal karena lembur / penyelesaian tugas.</span>
                  </div>
                </label>

                <label
                  className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition ${
                    konfirmasiJamPulang === 'kurang'
                      ? 'border-amber-500 bg-amber-50/70 ring-1 ring-amber-500/30'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="konfirmasi_pulang"
                    value="kurang"
                    checked={konfirmasiJamPulang === 'kurang'}
                    onChange={() => setKonfirmasiJamPulang('kurang')}
                    className="mt-0.5 h-4 w-4 text-amber-600 focus:ring-amber-500"
                  />
                  <div>
                    <span className="font-bold text-slate-900 block">⚠️ Kurang dari jam yang ditetapkan</span>
                    <span className="text-[11px] text-slate-500">Pulang lebih awal sebelum jam pulang standar proyek.</span>
                  </div>
                </label>
              </div>

              {/* Alasan / Keterangan Opsional */}
              <div>
                <label className="mb-1 block font-semibold text-slate-700">
                  Keterangan / Alasan Kepulangan (Opsional, dilihat oleh Admin)
                </label>
                <textarea
                  rows={2}
                  maxLength={255}
                  value={catatanPulang}
                  onChange={(e) => setCatatanPulang(e.target.value)}
                  placeholder="Contoh: Pekerjaan hari ini selesai lebih cepat / Lembur pemasangan kabel..."
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800 placeholder:text-slate-400 outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-100 bg-slate-50 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setShowDepartureConfirm(false)}
                disabled={isSubmitting}
                className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                Cek Foto Dulu
              </button>
              <button
                type="button"
                disabled={isSubmitting || loadingLokasi || !canSubmitAttendance}
                onClick={async () => {
                  setShowDepartureConfirm(false)
                  await handleSubmitFoto()
                }}
                className="flex-1 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-rose-700 disabled:opacity-50"
              >
                {isSubmitting ? 'Mengirim...' : '✅ Konfirmasi & Kirim Absen'}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  )
}
