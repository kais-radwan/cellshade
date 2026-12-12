//! xRenderEngine 0.2.0. The fixture contains the GLB's 16 RGB colors followed
//! by its original little-endian position/normal arrays, one pair per material.
use std::{env, fs, time::Instant};
use xre::prelude::*;
mod bench_sink;
use bench_sink::Sink;

fn main() {
    let args: Vec<_> = env::args().collect();
    let data = fs::read(&args[1]).unwrap();
    let size = UVec2::new(args[2].parse().unwrap(), args[3].parse().unwrap());
    let frames: usize = args[4].parse().unwrap();
    let (palette, geometry) = data.split_at(16 * 3);
    const COUNT: usize = 1024 * 3;
    assert_eq!(geometry.len(), 16 * COUNT * 2 * 12);
    let mut values = geometry
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()));
    let mut vectors = || {
        (0..COUNT)
            .map(|_| {
                Vec3::new(
                    values.next().unwrap(),
                    values.next().unwrap(),
                    values.next().unwrap(),
                )
            })
            .collect()
    };
    let mut parts = Vec::new();
    let mut lo = Vec3::splat(f32::INFINITY);
    let mut hi = Vec3::splat(f32::NEG_INFINITY);
    for rgb in palette.chunks_exact(3) {
        let mesh = Mesh {
            positions: vectors(),
            normals: vectors(),
            indices: (0..COUNT as u32)
                .step_by(3)
                .map(|i| [i, i + 1, i + 2])
                .collect(),
            ..Mesh::default()
        };
        let bounds = mesh.aabb();
        lo = lo.min(bounds.min);
        hi = hi.max(bounds.max);
        let base_color = Vec3::new(rgb[0] as f32, rgb[1] as f32, rgb[2] as f32) / 255.0;
        parts.push((
            mesh,
            Material {
                base_color,
                unlit: true,
                ..Material::default()
            },
        ));
    }
    let center = (lo + hi) * 0.5;
    let radius = (hi - lo).length() * 0.5;
    let triangles: usize = parts.iter().map(|(mesh, _)| mesh.triangle_count()).sum();
    let mut raster = Rasterizer::new();
    let mut buf = SampleBuffer::new(size, 1, 2);
    let mut output = CellBuffer::new(size);
    let cells = (size.x * size.y) as usize;
    let mut resolved = vec![None; cells];
    // Flat shading still evaluates the light rig for untextured materials.
    let lights = LightRig {
        lights: vec![],
        ambient: Vec3::ONE,
        fog: None,
    };
    let mut presenter = Presenter::new(
        Sink::default(),
        &Capabilities {
            color: ColorDepth::TrueColor,
            unicode: UnicodeLevel::HalfBlocks,
            size,
            synchronized_output: true,
            mouse: false,
        },
    );
    let start = Instant::now();
    for frame in 1..=frames {
        let (sin, cos) = (frame as f32 * (0.8 / 60.0)).sin_cos();
        let mut cam = Camera::look_at(center + 2.0 * radius * Vec3::new(sin, 0.0, cos), center);
        cam.projection = Projection::Perspective {
            fov_y: std::f32::consts::FRAC_PI_3,
            near: radius * 0.01,
            far: radius * 20.0,
        };
        let vp = cam.view_projection(size.x, size.y, 0.5);
        buf.clear([0, 0, 0]);
        for (mesh, mat) in &parts {
            raster.draw_mesh(
                &mut buf,
                mesh,
                Mat4::IDENTITY,
                vp,
                &lights,
                mat,
                ShadeMode::Flat,
                Cull::Back,
            );
        }
        resolve_cells(&buf, &HalfBlock, size.x, size.y, &mut resolved);
        for (y, row) in resolved.chunks_exact(size.x as usize).enumerate() {
            for (x, cell) in row.iter().enumerate() {
                output.set(x as u32, y as u32, cell.unwrap_or_default());
            }
        }
        presenter.present(&output).unwrap();
    }
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    let sink = presenter.into_inner();
    let first = std::str::from_utf8(&sink.first).unwrap();
    let blocks = first.matches(['▀', '▄']).count();
    let colors = palette
        .chunks_exact(3)
        .filter(|rgb| first.contains(&format!(";2;{};{};{}", rgb[0], rgb[1], rgb[2])))
        .count();
    assert!(
        blocks > 0 && colors >= 4 && sink.bytes > first.len(),
        "expected a moving, colored knot"
    );
    println!(
        r#"{{"mode":"blocks","frames":{frames},"cells":{cells},"triangles":{triangles},"colors":{colors},"blocks":{blocks},"bytes":{},"ms":{ms}}}"#,
        sink.bytes
    );
}
