/**
 * ResQnet 3D & Scroll Experience Engine
 * Three.js + GSAP ScrollTrigger + Lenis (ESM CDN)
 * Respects prefers-reduced-motion and optimizes for 60fps on mobile.
 */

const prefersReducedMotion =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function initScrollProgressBar() {
  const bar = document.getElementById('scroll-progress');
  if (!bar) return;

  const update = () => {
    const doc = document.documentElement;
    const maxScroll = Math.max(1, doc.scrollHeight - window.innerHeight);
    const progress = Math.min(1, Math.max(0, window.scrollY / maxScroll));
    bar.style.transform = `scaleX(${progress})`;
  };

  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update, { passive: true });
  update();
}

function initUseCaseTiltCards() {
  if (prefersReducedMotion || window.innerWidth < 768) return;
  const cards = document.querySelectorAll('.usecase-tilt-card');
  cards.forEach((card) => {
    card.addEventListener('mousemove', (e) => {
      const rect = card.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width - 0.5;
      const y = (e.clientY - rect.top) / rect.height - 0.5;
      const rotX = (-y * 10).toFixed(2);
      const rotY = (x * 10).toFixed(2);
      card.style.transform = `perspective(900px) rotateX(${rotX}deg) rotateY(${rotY}deg) translateY(-4px)`;
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = 'perspective(900px) rotateX(0deg) rotateY(0deg) translateY(0px)';
    });
  });
}

function initHeroThreeCanvas() {
  const canvas = document.getElementById('hero-3d-canvas');
  if (!canvas || prefersReducedMotion) return null;

  let disposed = false;
  let rafId = 0;

  (async () => {
    try {
      const THREE = await import('https://esm.sh/three@0.170.0');
      if (disposed) return;

      const isMobile = window.innerWidth < 768;
      const renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: !isMobile,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 100);
      camera.position.set(0, 0, 6.2);

      const shieldGroup = new THREE.Group();
      scene.add(shieldGroup);

      // Protective Teal Wireframe Icosahedron Shield
      const outerGeo = new THREE.IcosahedronGeometry(1.75, 1);
      const outerMat = new THREE.MeshBasicMaterial({
        color: 0x2dd4bf,
        wireframe: true,
        transparent: true,
        opacity: 0.38,
      });
      const outerShield = new THREE.Mesh(outerGeo, outerMat);
      shieldGroup.add(outerShield);

      // Secondary Indigo Inner Core
      const innerGeo = new THREE.OctahedronGeometry(1.05, 1);
      const innerMat = new THREE.MeshBasicMaterial({
        color: 0x6366f1,
        wireframe: true,
        transparent: true,
        opacity: 0.45,
      });
      const innerCore = new THREE.Mesh(innerGeo, innerMat);
      shieldGroup.add(innerCore);

      // Glowing Core Point
      const coreSphere = new THREE.Mesh(
        new THREE.SphereGeometry(0.32, 16, 16),
        new THREE.MeshBasicMaterial({
          color: 0x2dd4bf,
          transparent: true,
          opacity: 0.72,
        })
      );
      shieldGroup.add(coreSphere);

      // Location-Ping Ripple Rings
      const ripples = [];
      for (let i = 0; i < 3; i++) {
        const ringGeo = new THREE.RingGeometry(0.95, 1.0, 48);
        const ringMat = new THREE.MeshBasicMaterial({
          color: i % 2 === 0 ? 0x2dd4bf : 0x6366f1,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.5,
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.rotation.x = Math.PI * 0.42;
        ring.userData = { phase: i / 3 };
        scene.add(ring);
        ripples.push(ring);
      }

      // Particle Field (reduced on mobile for 60fps)
      const particleCount = isMobile ? 140 : 420;
      const positions = new Float32Array(particleCount * 3);
      for (let i = 0; i < particleCount; i++) {
        const radius = 2.2 + Math.random() * 4.5;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
        positions[i * 3 + 1] = radius * Math.sin(phi) * Math.sin(theta);
        positions[i * 3 + 2] = radius * Math.cos(phi) * 0.6;
      }
      const particleGeo = new THREE.BufferGeometry();
      particleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      const particleMat = new THREE.PointsMaterial({
        color: 0x2dd4bf,
        size: isMobile ? 0.045 : 0.035,
        transparent: true,
        opacity: 0.65,
      });
      const particles = new THREE.Points(particleGeo, particleMat);
      scene.add(particles);

      const resize = () => {
        const rect = canvas.parentElement?.getBoundingClientRect();
        const width = Math.max(300, rect?.width || window.innerWidth);
        const height = Math.max(320, rect?.height || 520);
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
      };
      resize();
      window.addEventListener('resize', resize, { passive: true });

      const pointer = { x: 0, y: 0, targetX: 0, targetY: 0 };
      window.addEventListener(
        'pointermove',
        (e) => {
          pointer.targetX = (e.clientX / window.innerWidth - 0.5) * 0.6;
          pointer.targetY = (e.clientY / window.innerHeight - 0.5) * 0.4;
        },
        { passive: true }
      );

      let scrollFactor = 0;
      window.addEventListener(
        'scroll',
        () => {
          scrollFactor = Math.min(1.5, window.scrollY / 600);
        },
        { passive: true }
      );

      const clock = new THREE.Clock();
      const animate = () => {
        if (disposed) return;
        rafId = requestAnimationFrame(animate);

        // Skip rendering when welcome section is hidden or tab is inactive
        const welcomeView = document.getElementById('view-welcome');
        if (document.hidden || (welcomeView && welcomeView.classList.contains('hidden'))) {
          return;
        }

        const elapsed = clock.getElapsedTime();
        pointer.x += (pointer.targetX - pointer.x) * 0.06;
        pointer.y += (pointer.targetY - pointer.y) * 0.06;

        outerShield.rotation.y = elapsed * 0.22 + pointer.x + scrollFactor * 0.9;
        outerShield.rotation.x = elapsed * 0.14 - pointer.y + scrollFactor * 0.4;

        innerCore.rotation.y = -elapsed * 0.35 - pointer.x * 0.6;
        innerCore.rotation.z = elapsed * 0.2;

        const pulse = 1 + Math.sin(elapsed * 2.2) * 0.08;
        coreSphere.scale.setScalar(pulse);

        particles.rotation.y = elapsed * 0.04 + pointer.x * 0.25;
        particles.rotation.x = -pointer.y * 0.2;

        ripples.forEach((ring) => {
          const t = (elapsed * 0.38 + ring.userData.phase) % 1;
          const s = 0.8 + t * 2.4;
          ring.scale.setScalar(s);
          ring.material.opacity = (1 - t) * 0.45;
        });

        renderer.render(scene, camera);
      };

      animate();
    } catch {
      // Graceful fallback if CDN is offline
    }
  })();

  return () => {
    disposed = true;
    cancelAnimationFrame(rafId);
  };
}

async function initLenisAndScrollTrigger() {
  if (prefersReducedMotion) return;

  try {
    const [{ default: gsap }, { ScrollTrigger }, { default: Lenis }] = await Promise.all([
      import('https://esm.sh/gsap@3.12.5'),
      import('https://esm.sh/gsap@3.12.5/ScrollTrigger'),
      import('https://esm.sh/lenis@1.1.18'),
    ]);

    gsap.registerPlugin(ScrollTrigger);

    // Smooth Lenis Scrolling
    const lenis = new Lenis({
      duration: 1.1,
      smoothWheel: true,
      touchMultiplier: 1.5,
    });

    lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add((time) => {
      lenis.raf(time * 1000);
    });
    gsap.ticker.lagSmoothing(0);

    // Smooth anchor navigation (e.g. Login / Get Started Free -> #account-form)
    document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
      anchor.addEventListener('click', (e) => {
        const href = anchor.getAttribute('href');
        if (!href || href === '#') return;
        const target = document.querySelector(href);
        if (target) {
          e.preventDefault();
          lenis.scrollTo(target, { offset: -90 });
        }
      });
    });

    // 1. Hero 3D Phone Mockup Scroll Rotation (rests straight at top)
    const phoneMockup = document.getElementById('hero-phone-mockup');
    if (phoneMockup) {
      gsap.fromTo(
        phoneMockup,
        { rotateY: 0, rotateX: 0, y: 0 },
        {
          rotateY: -14,
          rotateX: 6,
          y: -18,
          ease: 'none',
          scrollTrigger: {
            trigger: '#section-hero',
            start: 'top top',
            end: 'bottom top',
            scrub: 0.8,
          },
        }
      );
    }

    // 2. How ResQnet Works: Pinned on desktop (>= 1024px) + sequential step reveal + SVG line draw
    const howSection = document.getElementById('section-how-it-works');
    const howLine = document.getElementById('how-connecting-line');
    const howSteps = gsap.utils.toArray('.how-step-card');

    if (howSection && howSteps.length) {
      const mm = gsap.matchMedia();

      mm.add('(min-width: 1024px)', () => {
        if (howLine) {
          const length = howLine.getTotalLength ? howLine.getTotalLength() : 800;
          gsap.set(howLine, { strokeDasharray: length, strokeDashoffset: length });
        }

        const tl = gsap.timeline({
          scrollTrigger: {
            trigger: howSection,
            start: 'top 14%',
            end: '+=520',
            pin: true,
            scrub: 0.7,
            anticipatePin: 1,
          },
        });

        if (howLine) {
          tl.to(howLine, { strokeDashoffset: 0, duration: 1, ease: 'none' }, 0);
        }
        tl.from(
          howSteps,
          {
            y: 36,
            opacity: 0,
            scale: 0.94,
            stagger: 0.25,
            duration: 0.6,
            ease: 'power2.out',
          },
          0
        );
      });

      mm.add('(max-width: 1023px)', () => {
        gsap.from(howSteps, {
          y: 28,
          opacity: 0,
          stagger: 0.14,
          duration: 0.55,
          ease: 'power2.out',
          scrollTrigger: {
            trigger: howSection,
            start: 'top 82%',
            once: true,
          },
        });
      });
    }

    // 3. Real-World Use Cases reveal
    const useCaseCards = gsap.utils.toArray('.usecase-tilt-card');
    if (useCaseCards.length) {
      gsap.from(useCaseCards, {
        y: 34,
        opacity: 0,
        stagger: 0.1,
        duration: 0.6,
        ease: 'power2.out',
        scrollTrigger: {
          trigger: '#section-use-cases',
          start: 'top 82%',
          once: true,
        },
      });
    }

    // 4. Who It's For: Fly in from Z-axis depth with stagger
    const whoCards = gsap.utils.toArray('.who-depth-card');
    if (whoCards.length) {
      gsap.from(whoCards, {
        z: -140,
        scale: 0.86,
        opacity: 0,
        y: 30,
        stagger: 0.12,
        duration: 0.7,
        ease: 'power3.out',
        scrollTrigger: {
          trigger: '#section-who-for',
          start: 'top 82%',
          once: true,
        },
      });
    }

    // 5. Privacy & Zero-Trace Security: Animated "0 Bytes Uploaded" counter + SVG lock shackle close
    const privacySection = document.getElementById('section-privacy');
    const bytesCounter = document.getElementById('privacy-bytes-counter');
    const lockShackle = document.getElementById('privacy-lock-shackle');

    if (privacySection) {
      if (bytesCounter) {
        const state = { val: 256 };
        gsap.to(state, {
          val: 0,
          duration: 1.2,
          ease: 'power2.out',
          scrollTrigger: {
            trigger: privacySection,
            start: 'top 78%',
            once: true,
          },
          onUpdate: () => {
            bytesCounter.textContent = `${Math.round(state.val)} Bytes`;
          },
        });
      }

      if (lockShackle) {
        gsap.fromTo(
          lockShackle,
          { y: -8 },
          {
            y: 0,
            duration: 0.65,
            ease: 'back.out(1.7)',
            scrollTrigger: {
              trigger: privacySection,
              start: 'top 76%',
              once: true,
            },
          }
        );
      }
    }

    // 6. FAQ Reveal
    const faqItems = gsap.utils.toArray('#section-faq details');
    if (faqItems.length) {
      gsap.from(faqItems, {
        y: 22,
        opacity: 0,
        stagger: 0.08,
        duration: 0.5,
        ease: 'power2.out',
        scrollTrigger: {
          trigger: '#section-faq',
          start: 'top 84%',
          once: true,
        },
      });
    }

    // 7. Get Started Free zoom/reveal into #account-form
    const getStartedSection = document.getElementById('section-get-started');
    if (getStartedSection) {
      gsap.from(getStartedSection, {
        scale: 0.94,
        opacity: 0,
        y: 30,
        duration: 0.7,
        ease: 'power2.out',
        scrollTrigger: {
          trigger: getStartedSection,
          start: 'top 85%',
          once: true,
        },
      });
    }
  } catch {
    // Graceful fallback: all sections remain visible if CDN fails
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initScrollProgressBar();
  initUseCaseTiltCards();
  initHeroThreeCanvas();
  initLenisAndScrollTrigger();
});
