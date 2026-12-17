package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Actual nativePromise dispatch, with invalid inputs that cannot touch credential records. */
@RunWith(AndroidJUnit4.class)
public class RememberedLoginBridgeTest {
    private String evaluate(ActivityScenario<MainActivity> scenario, String script) throws Exception {
        AtomicReference<String> value = new AtomicReference<>();
        CountDownLatch complete = new CountDownLatch(1);
        scenario.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, result -> {
            value.set(result);
            complete.countDown();
        }));
        assertTrue("Native bridge JavaScript did not return", complete.await(10, TimeUnit.SECONDS));
        return value.get();
    }

    private void await(ActivityScenario<MainActivity> scenario, String condition) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        do {
            if ("true".equals(evaluate(scenario, condition))) return;
            Thread.sleep(50);
        } while (System.nanoTime() < deadline);
        fail("Remembered-login bridge did not reach the expected state");
    }

    private void ready(ActivityScenario<MainActivity> scenario) throws Exception {
        await(scenario, "location.origin==='https://localhost' && document.readyState==='complete'"
            + " && typeof window.Capacitor?.nativePromise==='function'");
    }

    @Test public void allThreeRegisteredMethodsReturnSafeTypedValidationErrors() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            assertEquals("true", evaluate(scenario, "Capacitor.isPluginAvailable('RememberedLogin')"));
            evaluate(scenario, "window.__rememberBridgeErrors=null;"
                + "Promise.all(['load','store','forget'].map(method=>"
                + "Capacitor.nativePromise('RememberedLogin',method,{server:'http://invalid-credential-server.invalid',"
                + "password:'synthetic-validation-secret'})"
                + ".then(()=>({method,unexpected:true})).catch(error=>({method,code:error.code,message:error.message}))))"
                + ".then(results=>window.__rememberBridgeErrors=results);true");
            await(scenario, "Array.isArray(window.__rememberBridgeErrors) && window.__rememberBridgeErrors.length===3");
            assertEquals("true", evaluate(scenario, "window.__rememberBridgeErrors.every(error=>"
                + "error.code==='REMEMBER_INVALID_SERVER' && !error.unexpected"
                + " && !error.message.includes('invalid-credential-server')"
                + " && !error.message.includes('synthetic-validation-secret'))"));
        }
    }

    @Test public void foregroundResumeNotifiesSharedConnectionUi() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            evaluate(scenario, "window.__catalogResumeCount=0;"
                + "window.addEventListener('media-catalog-resume',()=>window.__catalogResumeCount++);true");
            scenario.moveToState(Lifecycle.State.STARTED);
            scenario.moveToState(Lifecycle.State.RESUMED);
            await(scenario, "window.__catalogResumeCount===1");
        }
    }
}
