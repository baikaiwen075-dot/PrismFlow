package org.prismflow.app

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.Size
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.TorchState
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import java.io.IOException
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

class QrScanActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_MODE = "mode"
        const val EXTRA_LANGUAGE = "language"
        const val EXTRA_QR_RESULT = "qrResult"
        private const val STATE_PENDING_GALLERY_URI = "pendingGalleryUri"
    }

    private val executor = Executors.newSingleThreadExecutor()
    private val finished = AtomicBoolean(false)
    private var analysis: ImageAnalysis? = null
    private var galleryOnly = false
    private var pendingGalleryUri: Uri? = null
    @Volatile private var galleryActive = false
    private lateinit var labels: Context

    // Camera frames and gallery photos share the same worker and reader.
    private val reader = MultiFormatReader().apply {
        setHints(mapOf(
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
            DecodeHintType.TRY_HARDER to true,
            DecodeHintType.CHARACTER_SET to "UTF-8",
        ))
    }

    private val galleryPicker = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) {
            pendingGalleryUri = null
            galleryActive = false
            if (galleryOnly) finish()
        } else {
            decodeGalleryUri(uri)
        }
    }

    private fun decodeGalleryUri(uri: Uri) {
        pendingGalleryUri = uri
        galleryActive = true
        executor.execute {
            val text = decodeImageUri(uri)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                pendingGalleryUri = null
                galleryActive = false
                if (!text.isNullOrBlank()) {
                    completeScan(text)
                } else {
                    toast(R.string.qr_not_found)
                    if (galleryOnly) finish()
                }
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingGalleryUri?.let { outState.putString(STATE_PENDING_GALLERY_URI, it.toString()) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        galleryOnly = intent.getStringExtra(EXTRA_MODE) == "gallery"
        val locale = if (intent.getStringExtra(EXTRA_LANGUAGE)?.startsWith("zh", ignoreCase = true) == true) {
            Locale.SIMPLIFIED_CHINESE
        } else {
            Locale.US
        }
        labels = createConfigurationContext(Configuration(resources.configuration).apply { setLocale(locale) })
        val title = labels.getString(R.string.qr_scan_title)
        this.title = title

        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = false
        }

        val back = iconButton(ScanIcon.Back, R.string.qr_back) { finish() }
        val torch = iconButton(ScanIcon.Torch, R.string.qr_torch) {}.apply { visibility = View.GONE }
        val gallery = iconButton(ScanIcon.Gallery, R.string.qr_gallery, ::openGallery)
        val toolbar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.WHITE)
            addView(back, LinearLayout.LayoutParams(dp(48), dp(56)))
            addView(TextView(this@QrScanActivity).apply {
                text = title
                setTextColor(INK)
                textSize = 18f
                setTypeface(null, Typeface.BOLD)
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                gravity = Gravity.CENTER_VERTICAL
            }, LinearLayout.LayoutParams(0, dp(56), 1f))
            addView(torch, LinearLayout.LayoutParams(dp(48), dp(56)))
            addView(gallery, LinearLayout.LayoutParams(dp(48), dp(56)))
        }
        ViewCompat.setOnApplyWindowInsetsListener(toolbar) { view, insets ->
            val safeArea = insets.getInsets(WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safeArea.left, safeArea.top, safeArea.right, 0)
            insets
        }

        val preview = PreviewView(this).apply {
            scaleType = PreviewView.ScaleType.FILL_CENTER
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
        val viewfinder = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(preview, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(QrViewfinderOverlayView(this@QrScanActivity, title), FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }
        setContentView(LinearLayout(this).apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) isForceDarkAllowed = false
            orientation = LinearLayout.VERTICAL
            addView(toolbar, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(viewfinder, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        })

        val restoredUri = savedInstanceState?.getString(STATE_PENDING_GALLERY_URI)?.let(Uri::parse)
        if (restoredUri != null) {
            if (!galleryOnly) startCamera(preview, torch)
            decodeGalleryUri(restoredUri)
        } else if (galleryOnly) {
            if (savedInstanceState == null) window.decorView.post { openGallery() }
        } else {
            startCamera(preview, torch)
        }
    }

    private fun startCamera(previewView: PreviewView, torch: ImageButton) {
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            if (isFinishing || isDestroyed) return@addListener
            try {
                val cameraProvider = providerFuture.get()
                val preview = Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) }
                val resolution = ResolutionSelector.Builder()
                    .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                    .setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER))
                    .build()
                val imageAnalysis = ImageAnalysis.Builder()
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
                    .setResolutionSelector(resolution)
                    .build()
                val camera = cameraProvider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, imageAnalysis)
                analysis = imageAnalysis
                imageAnalysis.setAnalyzer(executor, ::analyze)
                installGestures(previewView, camera)
                if (camera.cameraInfo.hasFlashUnit()) {
                    val torchState = camera.cameraInfo.torchState
                    torch.visibility = View.VISIBLE
                    torch.setOnClickListener { camera.cameraControl.enableTorch(torchState.value != TorchState.ON) }
                    torchState.observe(this) { state ->
                        torch.isSelected = state == TorchState.ON
                        torch.setColorFilter(if (torch.isSelected) 0xff007aff.toInt() else INK)
                    }
                }
            } catch (_: Exception) {
                toast(R.string.qr_camera_unavailable)
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun installGestures(preview: PreviewView, camera: Camera) {
        val taps = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(event: MotionEvent) = true

            override fun onSingleTapUp(event: MotionEvent): Boolean {
                preview.performClick()
                val point = preview.meteringPointFactory.createPoint(event.x, event.y)
                camera.cameraControl.startFocusAndMetering(FocusMeteringAction.Builder(point).build())
                return true
            }
        })
        val zoom = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                val state = camera.cameraInfo.zoomState.value ?: return false
                val ratio = (state.zoomRatio * detector.scaleFactor).coerceIn(state.minZoomRatio, state.maxZoomRatio)
                camera.cameraControl.setZoomRatio(ratio)
                return true
            }
        })
        preview.setOnTouchListener { _, event ->
            zoom.onTouchEvent(event)
            taps.onTouchEvent(event)
            true
        }
    }

    private fun analyze(image: ImageProxy) {
        try {
            if (finished.get() || galleryActive) return
            val plane = image.planes[0]
            val width = image.width
            val height = image.height
            val stride = plane.rowStride
            val buffer = plane.buffer.duplicate()
            if (plane.pixelStride != 1 || stride < width || buffer.remaining() < (height - 1) * stride + width) return
            val y = ByteArray(buffer.remaining()).also { buffer.get(it) }
            val source = PlanarYUVLuminanceSource(y, stride, height, 0, 0, width, height, false)
            val text = decodeCameraSource(source) ?: run {
                // A quarter-turn changes the histogram sample rows for portrait frames.
                val rotated = ByteArray(width * height)
                for (row in 0 until height) {
                    for (column in 0 until width) {
                        rotated[column * height + height - 1 - row] = y[row * stride + column]
                    }
                }
                decodeCameraSource(PlanarYUVLuminanceSource(rotated, height, width, 0, 0, height, width, false))
            }
            if (!text.isNullOrBlank()) runOnUiThread { if (!galleryActive) completeScan(text) }
        } finally {
            image.close()
        }
    }

    private fun decodeCameraSource(source: LuminanceSource): String? {
        val cropSize = (minOf(source.width, source.height) * 0.8).roundToInt()
        val crop = source.crop((source.width - cropSize) / 2, (source.height - cropSize) / 2, cropSize, cropSize)
        return decode(crop) ?: decode(source)
    }

    private fun decode(source: LuminanceSource): String? {
        for (luminance in listOf(source, source.invert())) {
            val hybrid = read(BinaryBitmap(HybridBinarizer(luminance)))
            if (hybrid != null) return hybrid
            val global = read(BinaryBitmap(GlobalHistogramBinarizer(luminance)))
            if (global != null) return global
        }
        return null
    }

    private fun read(bitmap: BinaryBitmap): String? = try {
        reader.decodeWithState(bitmap).text?.takeIf { it.isNotBlank() }
    } catch (_: NotFoundException) {
        null
    } finally {
        reader.reset()
    }

    private fun openGallery() {
        if (galleryActive || finished.get() || isFinishing) return
        galleryActive = true
        try {
            galleryPicker.launch("image/*")
        } catch (_: ActivityNotFoundException) {
            galleryActive = false
            toast(R.string.qr_gallery_unavailable)
            if (galleryOnly) finish()
        }
    }

    private fun decodeImageUri(uri: Uri): String? {
        try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            val longest = maxOf(bounds.outWidth, bounds.outHeight).toLong()
            var sampleSize = 1
            while ((longest + sampleSize - 1) / sampleSize > 2048) sampleSize *= 2
            val options = BitmapFactory.Options().apply {
                inSampleSize = sampleSize
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            val bitmap = contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) }
                ?: return null
            return try {
                val width = bitmap.width
                val height = bitmap.height
                if (maxOf(width, height) > 2048) return null
                val pixels = IntArray(width * height)
                bitmap.getPixels(pixels, 0, width, 0, 0, width, height)
                decode(RGBLuminanceSource(width, height, pixels))
            } finally {
                bitmap.recycle()
            }
        } catch (_: IOException) {
            return null
        } catch (_: SecurityException) {
            return null
        } catch (_: IllegalArgumentException) {
            return null
        }
    }

    private fun completeScan(text: String) {
        if (isFinishing || isDestroyed || !finished.compareAndSet(false, true)) return
        val feedback = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM
            else HapticFeedbackConstants.VIRTUAL_KEY
        window.decorView.performHapticFeedback(feedback)
        setResult(RESULT_OK, Intent().putExtra(EXTRA_QR_RESULT, text))
        finish()
    }

    private fun toast(stringId: Int) = Toast.makeText(this, labels.getString(stringId), Toast.LENGTH_SHORT).show()

    private fun iconButton(icon: ScanIcon, stringId: Int, action: () -> Unit) = ImageButton(this).apply {
        val background = TypedValue()
        theme.resolveAttribute(android.R.attr.selectableItemBackgroundBorderless, background, true)
        setBackgroundResource(background.resourceId)
        contentDescription = labels.getString(stringId)
        tooltipText = contentDescription
        setImageDrawable(ScanIconDrawable(icon, dp(24)))
        scaleType = ImageView.ScaleType.CENTER
        setOnClickListener { action() }
    }

    override fun onDestroy() {
        finished.set(true)
        analysis?.clearAnalyzer()
        executor.shutdown()
        super.onDestroy()
    }
}

private val INK = 0xff111111.toInt()

private fun Context.dp(value: Int) = (resources.displayMetrics.density * value).roundToInt()

private class QrViewfinderOverlayView(context: Context, private val caption: String) : View(context) {
    private val outline = Path()
    private val scrim = Paint().apply { color = 0x88000000.toInt() }
    private val bracket = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xff34c759.toInt()
        style = Paint.Style.STROKE
        strokeWidth = 3.5f * resources.displayMetrics.density
    }
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textAlign = Paint.Align.CENTER
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 16f, resources.displayMetrics)
    }

    override fun onDraw(canvas: Canvas) {
        val size = minOf(width, height) * 0.68f
        val left = (width - size) / 2
        val top = (height - size) / 2
        val right = left + size
        val bottom = top + size
        canvas.drawRect(0f, 0f, width.toFloat(), top, scrim)
        canvas.drawRect(0f, bottom, width.toFloat(), height.toFloat(), scrim)
        canvas.drawRect(0f, top, left, bottom, scrim)
        canvas.drawRect(right, top, width.toFloat(), bottom, scrim)

        val arm = context.dp(26).toFloat()
        outline.reset()
        corner(left, top, arm, arm)
        corner(right, top, -arm, arm)
        corner(left, bottom, arm, -arm)
        corner(right, bottom, -arm, -arm)
        canvas.drawPath(outline, bracket)
        val baseline = (bottom + context.dp(28)).coerceAtMost(height - text.descent())
        canvas.drawText(caption, width / 2f, baseline, text)
    }

    private fun corner(x: Float, y: Float, horizontal: Float, vertical: Float) {
        outline.moveTo(x, y + vertical)
        outline.lineTo(x, y)
        outline.lineTo(x + horizontal, y)
    }
}

private enum class ScanIcon { Back, Torch, Gallery }

private class ScanIconDrawable(private val icon: ScanIcon, private val size: Int) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = INK
        style = Paint.Style.STROKE
        strokeWidth = 1.8f
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val path = Path().apply {
        when (icon) {
            ScanIcon.Back -> {
                moveTo(11f, 5f)
                lineTo(4f, 12f)
                lineTo(11f, 19f)
                moveTo(4f, 12f)
                lineTo(21f, 12f)
            }
            ScanIcon.Torch -> {
                moveTo(6f, 3f)
                lineTo(18f, 3f)
                lineTo(18f, 7f)
                lineTo(15f, 11f)
                lineTo(15f, 21f)
                lineTo(9f, 21f)
                lineTo(9f, 11f)
                lineTo(6f, 7f)
                close()
                moveTo(6f, 7f)
                lineTo(18f, 7f)
            }
            ScanIcon.Gallery -> {
                addRoundRect(3f, 4f, 21f, 20f, 2f, 2f, Path.Direction.CW)
                addCircle(8f, 9f, 1.25f, Path.Direction.CW)
                moveTo(3f, 17f)
                lineTo(8f, 13f)
                lineTo(11f, 16f)
                lineTo(16f, 11f)
                lineTo(21f, 16f)
            }
        }
    }

    override fun draw(canvas: Canvas) {
        val saved = canvas.save()
        canvas.translate(bounds.left.toFloat(), bounds.top.toFloat())
        canvas.scale(bounds.width() / 24f, bounds.height() / 24f)
        canvas.drawPath(path, paint)
        canvas.restoreToCount(saved)
    }

    override fun getIntrinsicWidth() = size
    override fun getIntrinsicHeight() = size
    override fun getOpacity() = PixelFormat.TRANSLUCENT
    override fun setAlpha(alpha: Int) { paint.alpha = alpha }
    override fun setColorFilter(filter: ColorFilter?) { paint.colorFilter = filter }
}
